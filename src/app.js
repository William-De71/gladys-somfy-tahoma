// -----------------------------------------------------------------------------
// The integration: every Gladys handler, registered before connect().
//
//   discovery   every device of the box that Gladys can show (src/devices.js),
//               published after each read of the setup
//   states      pushed by the event listener of the box (src/box.js); only
//               the devices the user created are published
//   transport   the channel in use, per device: local, cloud, or unreachable;
//               degraded (orange dot) when it is not the preferred one
//   commands    Gladys features, scene actions, widget buttons -> one
//               execution on the box (`exec/apply`)
//   refresh     `local_refresh`: the box reads again by radio the io covers,
//               lights and plugs added to Gladys (src/box.js)
//   scenes      failed commands, devices lost and found, box lost and found
//               -> scene events; TaHoma scenarios and named commands as
//               scene actions
// -----------------------------------------------------------------------------

import { DEVICE_TRANSPORTS, logger as sdkLogger } from '@gladysassistant/integration-sdk';
import { createBox } from './box.js';
import { diffConfig, normalizeConfig } from './config.js';
import {
  buildDevice,
  commandsFor,
  deviceValues,
  DEVICE_TYPE,
  FEATURE_KEYS,
  memorizeCommands,
  namedCommand,
  positionCommands,
} from './devices.js';
import { t, text, truncate, truncateAll, LANGUAGES } from './i18n.js';
import { ERROR_KINDS } from './overkiz/http.js';
import {
  coverOf,
  coverStateOf,
  isMoving,
  isSwitch,
  lightOf,
  opennessOf,
  platformIdOf,
  signalOf,
  STATES,
} from './overkiz/model.js';
import { failuresOf, SCENE_ACTIONS, SCENE_TRIGGERS } from './scenes.js';
import { createStatePublisher } from './states.js';
import { createStorage } from './storage.js';
import {
  buildCoverWidget,
  buildOverviewWidget,
  buildScenariosWidget,
  chooseScenarios,
  EXTRA_BUTTONS,
  WIDGET_ACTIONS,
  WIDGETS,
} from './widgets.js';

export const ACTIONS = { TEST: 'test_connection', ENABLE_LOCAL: 'enable_local' };

const OFFLINE_AFTER_MS = 60 * 1000;
const WIDGET_REFRESH_SPACING_MS = 11 * 1000;
// A plug reports its power at every small variation: Gladys flags a feature
// storing a state every 10 s on average as "very chatty".
const POWER_SPACING_MS = 30 * 1000;
const EXECUTION_LABEL = 'Gladys Assistant';
const MAX_MESSAGE = 1800;
const MAX_TRACKED = 200;

// A boolean field or setting may come as a string from the Gladys UI.
const yes = (value) => value === true || value === 'true' || value === 1 || value === '1';

/**
 * A configuration button that did not do its job: Gladys shows the message in
 * red, in the user's language. The SDK sends `error.message` as it is and the
 * core passes a multi-language object to the Configuration screen; a returned
 * message would be shown in green, as a success.
 */
class ActionFailure extends Error {
  /**
   * @param {{en: string, fr: string, de: string, es: string}} message - Multi-language message.
   */
  constructor(message) {
    super(message.en);
    this.name = 'ActionFailure';
    this.message = message;
  }
}

/**
 * @description The reason of a channel failure, in words.
 * @param {object|null} error - OverkizError.
 * @param {'local'|'cloud'} kind - Channel.
 * @returns {object} Multi-language reason.
 */
export function reasonOf(error, kind) {
  if (!error) {
    return t('reasonUnknown');
  }
  if (error.code === 'NO_HOST') {
    return t('reasonNoHost');
  }
  switch (error.kind) {
    case ERROR_KINDS.CREDENTIALS:
      return t(kind === 'local' ? 'reasonToken' : 'reasonPassword');
    case ERROR_KINDS.RATE:
      return t('reasonRate');
    case ERROR_KINDS.MAINTENANCE:
      return t('reasonMaintenance');
    case ERROR_KINDS.TLS:
      return t('reasonTls');
    case ERROR_KINDS.NETWORK:
    case ERROR_KINDS.SESSION:
      return t('reasonNetwork');
    default:
      return t('reasonOther', { message: truncate(error.message, 80) });
  }
}

/**
 * @description Wire the integration.
 * @param {object} gladys - SDK client (or the fake one of the tests).
 * @param {object} [deps] - Dependencies.
 * @param {object} [deps.storage] - src/storage.js storage.
 * @param {object} [deps.logger] - Logger.
 * @param {Function} [deps.now] - Clock (ms).
 * @param {object} [deps.timings] - Box timings and `offlineAfterMs` (tests).
 * @param {object} [deps.factories] - Client factories (tests).
 * @param {Function} [deps.scan] - mDNS scan (tests).
 * @returns {object} `{ start, stop, box, … }`.
 */
export function createApp(
  gladys,
  {
    storage = createStorage(),
    logger = sdkLogger,
    now = Date.now,
    timings = {},
    factories,
    scan,
  } = {},
) {
  const offlineAfterMs = timings.offlineAfterMs ?? OFFLINE_AFTER_MS;
  let config = normalizeConfig(gladys.config ?? {});
  let statusKey = '';
  let discoveredKey = '';
  let discoveredCount = 0;
  let offlineTimer = null;
  let offlineFired = false;
  const created = new Set(); // device external ids
  const gladysNames = new Map(); // device external id -> name in Gladys
  const urlsById = new Map(); // device external id -> deviceURL
  const transports = new Map(); // device external id -> published key
  const widgetRefresh = new Map();
  const discreetIds = new Set(); // device external ids whose discreet switch is on
  const fromScenes = new Set(); // execution ids started by scene actions
  const refreshes = new Set(); // execution ids of advancedRefresh (local_refresh)
  const labels = new Map(); // execution id -> label

  const states = createStatePublisher(gladys, {
    logger,
    now,
    isCreated: (externalId) => created.has(externalId),
    throttled: (featureId) => (featureId.endsWith(':power') ? POWER_SPACING_MS : 0),
  });

  const safely = (task, what) =>
    Promise.resolve()
      .then(task)
      .catch((error) => logger.warn(`TaHoma: ${what} failed: ${error?.message ?? error}`));

  const remember = (set, value) => {
    set.add(value);
    if (set.size > MAX_TRACKED) {
      set.delete(set.values().next().value);
    }
  };

  const box = createBox({
    gladys,
    storage,
    logger,
    now,
    timings,
    factories,
    scan,
    // What `local_refresh` reads again: the devices added to Gladys whose
    // state matters (covers with a feedback, lights, plugs), not the
    // sensors, which report by themselves.
    refreshTargets: (devices) =>
      devices.filter(
        (device) =>
          created.has(deviceIdOf(device)) &&
          (coverOf(device)?.feedback || lightOf(device) || isSwitch(device)),
      ),
    onUpdate: (what, data) => onBoxUpdate(what, data),
  });
  const view = box.state;

  // --- Ids ---------------------------------------------------------------------------------

  const idsOf = (device) => gladys.externalIds(DEVICE_TYPE, platformIdOf(device.url));
  const deviceIdOf = (device) => idsOf(device).device;
  const nameOf = (device) => gladysNames.get(deviceIdOf(device)) || device.label;

  /** The discreet switch of a cover is on (and the motor offers low speed). */
  const isDiscreet = (device) =>
    Boolean(coverOf(device)?.discreet) && discreetIds.has(deviceIdOf(device));

  const indexDevices = () => {
    for (const device of view.devices.values()) {
      urlsById.set(deviceIdOf(device), device.url);
    }
  };

  // --- Radio signal in the logs ----------------------------------------------------------

  const signals = new Map();

  /**
   * @description Say the radio signal in the logs: every io device at the
   * first reading, weakest first, then a device whenever it changes strength
   * (strong, medium, weak: the colours of the cover widget), not at every
   * percent: the gauge moves a little at each radio exchange.
   * @param {Iterable<object>} devices - The devices just read.
   */
  const logSignals = (devices) => {
    const first = signals.size === 0;
    const read = [];
    for (const device of devices) {
      const signal = signalOf(device);
      if (!signal) {
        continue;
      }
      const before = signals.get(device.url);
      if (first) {
        read.push({ name: nameOf(device), percent: signal.percent });
      } else if (before?.level !== signal.level) {
        const change = before ? `${before.percent}% -> ${signal.percent}%` : `${signal.percent}%`;
        const line = `TaHoma: radio signal of ${nameOf(device)}: ${change}`;
        if (signal.level === 'weak') {
          logger.warn(line);
        } else {
          logger.info(line);
        }
      } else {
        // Same strength: keep the percent last logged, the next change says
        // where it came from.
        continue;
      }
      signals.set(device.url, signal);
    }
    if (read.length > 0) {
      read.sort((a, b) => a.percent - b.percent);
      const list = read.map(({ name, percent }) => `${name} ${percent}%`);
      logger.info(`TaHoma: radio signal of the io devices: ${list.join(', ')}`);
    }
  };

  // --- Widgets, transports, status -------------------------------------------------------

  const refreshWidget = (key) => {
    const slot = widgetRefresh.get(key) ?? { at: -Infinity, timer: null };
    widgetRefresh.set(key, slot);
    const wait = slot.at + WIDGET_REFRESH_SPACING_MS - now();
    if (wait <= 0) {
      slot.at = now();
      safely(() => gladys.requestWidgetRefresh(key), 'widget refresh');
    } else if (!slot.timer) {
      slot.timer = setTimeout(() => {
        slot.timer = null;
        refreshWidget(key);
      }, wait);
      slot.timer.unref?.();
    }
  };
  const refreshWidgets = (keys = Object.values(WIDGETS)) => keys.forEach(refreshWidget);

  const configured = () => box.localConfigured() || box.cloudConfigured();
  const degraded = () =>
    Boolean(view.transport && view.preferred && view.transport !== view.preferred);

  /** The transport badge of every created device of the box. */
  const transportEntry = (externalId) => {
    if (!view.transport) {
      return { external_id: externalId, transport: DEVICE_TRANSPORTS.UNREACHABLE };
    }
    const entry = { external_id: externalId, transport: view.transport };
    if (degraded()) {
      entry.degraded = true;
      entry.message = truncateAll(
        t(view.transport === 'cloud' ? 'degradedCloud' : 'degradedLocal', {
          reason: reasonOf(view.failures[view.preferred], view.preferred),
        }),
        200,
      );
    }
    return entry;
  };

  const publishTransports = (force = false) => {
    const list = [];
    for (const externalId of created) {
      if (!urlsById.has(externalId)) {
        continue;
      }
      const entry = transportEntry(externalId);
      const key = JSON.stringify(entry);
      if (force || transports.get(externalId) !== key) {
        transports.set(externalId, key);
        list.push(entry);
      }
    }
    for (let index = 0; index < list.length; index += 100) {
      const batch = list.slice(index, index + 100);
      safely(() => gladys.publishTransports(batch), 'transport badges');
    }
  };

  /** The connection status, as shown in the configuration screen. */
  const statusOf = () => {
    if (!configured()) {
      return { key: 'none', connected: false, message: t('statusNotConfigured') };
    }
    const devices = discoveredCount;
    const pin = view.pin ?? '?';
    if (!view.transport) {
      const parts = ['local', 'cloud']
        .filter((kind) => (kind === 'local' ? box.localConfigured() : box.cloudConfigured()))
        .map((kind) => ({ kind, reason: reasonOf(view.failures[kind], kind) }));
      const message = {};
      for (const language of LANGUAGES) {
        const reasons = parts
          .map(({ kind, reason }) =>
            text('reasonLine', language, {
              channel: text(`channel_${kind}`, language),
              reason: reason[language],
            }),
          )
          .join(' ; ');
        message[language] = text('statusUnreachable', language, { reasons });
      }
      return {
        key: `off:${JSON.stringify(message.en)}`,
        connected: false,
        message,
      };
    }
    if (degraded()) {
      const key = view.transport === 'cloud' ? 'statusCloudFallback' : 'statusLocalFallback';
      return {
        key: `${key}:${pin}:${devices}:${view.failures[view.preferred]?.message}`,
        connected: true,
        message: t(key, {
          pin,
          devices,
          reason: reasonOf(view.failures[view.preferred], view.preferred),
        }),
      };
    }
    const key = view.transport === 'local' ? 'statusLocal' : 'statusCloud';
    return { key: `${key}:${pin}:${devices}`, connected: true, message: t(key, { pin, devices }) };
  };

  const publishStatus = (force = false) => {
    const status = statusOf();
    if (force || status.key !== statusKey) {
      statusKey = status.key;
      safely(
        () => gladys.setConnectionStatus(status.connected, truncateAll(status.message, 500)),
        'status',
      );
    }
  };

  // --- Scene events -------------------------------------------------------------------------

  const fire = (key, data) =>
    safely(() => gladys.publishSceneEvent(key, data), `scene event ${key}`);

  const online = () => Boolean(view.transport) && view.gatewayAlive !== false;

  const watchOnline = () => {
    const data = () => ({
      transport: view.transport ?? 'none',
      pin: view.pin ?? '',
    });
    if (online()) {
      clearTimeout(offlineTimer);
      offlineTimer = null;
      if (offlineFired) {
        offlineFired = false;
        fire(SCENE_TRIGGERS.BOX_CONNECTION_CHANGED, { state: 'online', ...data() });
      }
      return;
    }
    if (!offlineFired && !offlineTimer && configured()) {
      offlineTimer = setTimeout(() => {
        offlineTimer = null;
        if (!online() && !offlineFired) {
          offlineFired = true;
          fire(SCENE_TRIGGERS.BOX_CONNECTION_CHANGED, { state: 'offline', ...data() });
        }
      }, offlineAfterMs);
      offlineTimer.unref?.();
    }
  };

  const onExecution = (event) => {
    const execId = String(event.execId ?? '');
    if (event.name === 'ExecutionRegisteredEvent' && execId) {
      labels.set(execId, String(event.label ?? ''));
    }
    const failures = failuresOf(event);
    // A device that does not answer a refresh is reported by its
    // availability, not as a failed command at every round.
    if (!failures || fromScenes.has(execId) || refreshes.has(execId)) {
      return;
    }
    for (const { url, failure } of failures) {
      const device = url ? view.devices.get(url) : null;
      const deviceId = device ? deviceIdOf(device) : '';
      if (device && !created.has(deviceId)) {
        continue;
      }
      fire(SCENE_TRIGGERS.COMMAND_FAILED, {
        device: deviceId,
        device_name: device ? truncate(nameOf(device), 200) : '',
        failure_type: truncate(failure, 100),
        label: truncate(labels.get(execId) ?? '', 200),
      });
    }
  };

  // --- Box updates ----------------------------------------------------------------------------

  const pushDevice = (device) => {
    const ids = idsOf(device);
    for (const [key, value] of deviceValues(device, { discreet: isDiscreet(device) })) {
      states.push(ids.feature(key), value);
    }
  };

  const publishDiscovered = () => {
    const devices = [...view.devices.values()]
      .map((device) => buildDevice(gladys, device, config.language))
      .filter(Boolean);
    discoveredCount = devices.length;
    const key = JSON.stringify(devices);
    if (key === discoveredKey) {
      return Promise.resolve();
    }
    discoveredKey = key;
    return safely(() => gladys.publishDiscoveredDevices(devices), 'discovery');
  };

  function onBoxUpdate(what, data) {
    switch (what) {
      case 'connection':
        publishTransports();
        publishStatus();
        watchOnline();
        refreshWidgets();
        break;
      case 'setup':
        indexDevices();
        publishDiscovered();
        view.devices.forEach(pushDevice);
        logSignals(view.devices.values());
        publishTransports();
        publishStatus();
        refreshWidgets([WIDGETS.COVER, WIDGETS.OVERVIEW]);
        break;
      case 'states':
        pushDevice(data.device);
        logSignals([data.device]);
        if (coverOf(data.device)) {
          refreshWidgets([WIDGETS.COVER, WIDGETS.OVERVIEW]);
        }
        break;
      case 'availability': {
        const deviceId = deviceIdOf(data.device);
        if (created.has(deviceId)) {
          fire(SCENE_TRIGGERS.AVAILABILITY_CHANGED, {
            device: deviceId,
            device_name: truncate(nameOf(data.device), 200),
            state: data.available ? 'available' : 'unavailable',
          });
        }
        refreshWidgets([WIDGETS.COVER, WIDGETS.OVERVIEW]);
        break;
      }
      case 'execution':
        onExecution(data);
        break;
      case 'gateway':
        watchOnline();
        refreshWidgets([WIDGETS.OVERVIEW]);
        break;
      case 'scenarios':
        refreshWidgets([WIDGETS.SCENARIOS]);
        break;
      case 'refresh':
        remember(refreshes, data.execId);
        break;
      default:
        break;
    }
  }

  // --- Commands ---------------------------------------------------------------------------------

  const userError = (key, vars = {}) => new Error(text(key, config.language, vars));

  const deviceOfId = (externalId) => {
    const deviceId = String(externalId ?? '')
      .split(':')
      .slice(0, 4)
      .join(':');
    const url = urlsById.get(deviceId);
    const device = url ? view.devices.get(url) : null;
    if (!device) {
      throw userError(view.transport ? 'errorUnknownDevice' : 'errorUnreachable', {
        name: gladysNames.get(deviceId) ?? deviceId,
      });
    }
    return device;
  };

  /** Send commands to one device, mapping the errors to user texts. */
  const send = async (device, commands) => {
    if (!commands || commands.length === 0) {
      return '';
    }
    try {
      return await box.execute([{ deviceURL: device.url, commands }], EXECUTION_LABEL);
    } catch (error) {
      throw userError(error.code === 'NO_CHANNEL' ? 'errorUnreachable' : 'errorRefused', {
        name: nameOf(device),
        error: truncate(error?.message ?? error, 200),
      });
    }
  };

  /** Turn the discreet switch of a cover on or off: kept in /data. */
  const setDiscreet = async (device, on) => {
    if (!coverOf(device)?.discreet) {
      throw userError('errorNoDiscreet', { name: nameOf(device) });
    }
    const id = deviceIdOf(device);
    if (on === discreetIds.has(id)) {
      pushDevice(device);
      return;
    }
    if (on) {
      discreetIds.add(id);
    } else {
      discreetIds.delete(id);
    }
    await storage.write('discreet.json', discreetIds.size > 0 ? [...discreetIds] : null);
    pushDevice(device);
    refreshWidgets([WIDGETS.COVER]);
  };

  gladys.onSetValue(async (gladysDevice, feature, value) => {
    const device = deviceOfId(gladysDevice.external_id);
    const key = String(feature.external_id).split(':').pop();
    if (key === FEATURE_KEYS.DISCREET) {
      await setDiscreet(device, Number(value) > 0);
      return;
    }
    let commands;
    try {
      commands = commandsFor(device, key, value, { discreet: isDiscreet(device) });
    } catch (error) {
      if (error instanceof RangeError) {
        throw userError('errorValue', { value: truncate(error.message, 60) });
      }
      throw error;
    }
    await send(device, commands);
    if (key === FEATURE_KEYS.STATE && !coverOf(device)?.feedback) {
      // RTS: nothing comes back, the next press must reach Gladys even if equal.
      states.forget(feature.external_id);
    }
  });

  // --- Device events -------------------------------------------------------------------------

  const track = (device) => {
    if (!device?.external_id || !String(device.external_id).includes(`:${DEVICE_TYPE}:`)) {
      return false;
    }
    created.add(device.external_id);
    gladysNames.set(device.external_id, device.name ?? '');
    const url = device.params?.find?.((param) => param.name === 'TAHOMA_DEVICE_URL')?.value;
    if (url && !urlsById.has(device.external_id)) {
      urlsById.set(device.external_id, url);
    }
    return true;
  };

  gladys.onDeviceCreated(async (device) => {
    if (track(device)) {
      // States published before the creation were thrown away by Gladys.
      states.republish(device.external_id);
      const url = urlsById.get(device.external_id);
      const known = url ? view.devices.get(url) : null;
      if (known) {
        pushDevice(known);
      }
      publishTransports(true);
    }
    refreshWidgets();
  });

  gladys.onDeviceUpdated?.(async (device) => {
    if (track(device)) {
      states.republish(device.external_id);
      // The "Update" of the Discovery screen saves the device as published,
      // which drops the GLADYS_TRANSPORT params the core keeps for the
      // badge: send it again.
      transports.delete(device.external_id);
      publishTransports();
    }
    refreshWidgets();
  });

  gladys.onDeviceDeleted?.(async (device) => {
    if (device?.external_id) {
      created.delete(device.external_id);
      transports.delete(device.external_id);
      gladysNames.delete(device.external_id);
      states.forget(device.external_id);
      if (discreetIds.delete(device.external_id)) {
        await safely(
          () => storage.write('discreet.json', discreetIds.size > 0 ? [...discreetIds] : null),
          'discreet save',
        );
      }
    }
    refreshWidgets();
  });

  gladys.onScanRequest(async () => {
    discoveredKey = '';
    if (view.transport) {
      await box.refresh().catch(() => {});
    } else {
      await box.connect();
    }
    await publishDiscovered();
  });

  gladys.onConfigUpdated(async (raw) => {
    const previous = config;
    config = normalizeConfig(raw ?? {});
    const changes = diffConfig(previous, config);
    if (changes.language) {
      discoveredKey = '';
      await publishDiscovered();
    }
    await box.reconfigure(config, changes);
    publishStatus(true);
    publishTransports(true);
  });

  // --- Configuration buttons ------------------------------------------------------------------

  gladys.onAction(ACTIONS.TEST, async () => {
    if (!configured()) {
      throw new ActionFailure(t('statusNotConfigured'));
    }
    await box.connect();
    if (box.cloudConfigured()) {
      await box.refreshScenarios(true).catch(() => {});
    }
    const status = statusOf();
    publishStatus(true);
    const message = {};
    for (const language of LANGUAGES) {
      const extra = box.cloudConfigured()
        ? ` ${text('testScenarios', language, { count: view.scenarios.length })}`
        : '';
      message[language] = `${status.message[language]}${extra}`;
    }
    if (!status.connected) {
      throw new ActionFailure(truncateAll(message, MAX_MESSAGE));
    }
    return truncateAll(message, MAX_MESSAGE);
  });

  gladys.onAction(ACTIONS.ENABLE_LOCAL, async () => {
    try {
      const { pin } = await box.enableLocal();
      publishStatus(true);
      return view.transport === 'local'
        ? t('enableLocalOk', { pin })
        : t('enableLocalPending', {
            pin,
            reason: reasonOf(view.failures.local, 'local'),
          });
    } catch (error) {
      // The token in use already reaches the box: local mode is on, whatever
      // the account said. Not a failure.
      if (view.transport === 'local') {
        const pin = view.pin ?? '?';
        return error.code === 'NO_ACCOUNT'
          ? t('enableLocalAlready', { pin })
          : t('enableLocalAlreadyNoToken', { pin, reason: reasonOf(error, 'cloud') });
      }
      if (error.code === 'NO_ACCOUNT') {
        throw new ActionFailure(t('enableLocalNoAccount'));
      }
      if (error.code === 'NO_BOX') {
        throw new ActionFailure(t('enableLocalNoBox'));
      }
      throw new ActionFailure(t('enableLocalFailed', { reason: reasonOf(error, 'cloud') }));
    }
  });

  // --- Scene actions --------------------------------------------------------------------------

  const findScenario = (name) => {
    const wanted = String(name ?? '').trim();
    const lower = wanted.toLowerCase();
    return (
      view.scenarios.find((scenario) => scenario.oid === wanted) ??
      view.scenarios.find((scenario) => scenario.label.toLowerCase() === lower) ??
      null
    );
  };

  const runScenario = async (scenario) => {
    try {
      return await box.runScenario(scenario);
    } catch (error) {
      throw userError(error.code === 'NO_CHANNEL' ? 'errorBoxUnreachable' : 'errorScenario', {
        name: scenario.label,
        error: truncate(error?.message ?? error, 200),
      });
    }
  };

  gladys.onSceneAction(SCENE_ACTIONS.RUN_SCENARIO, async (fields = {}) => {
    let scenario = findScenario(fields.scenario);
    if (!scenario && box.cloudConfigured()) {
      await box.refreshScenarios(true).catch(() => {});
      scenario = findScenario(fields.scenario);
    }
    if (!scenario) {
      throw userError(box.cloudConfigured() ? 'errorNoScenario' : 'errorScenariosNeedCloud', {
        name: truncate(fields.scenario, 80),
      });
    }
    const execId = await runScenario(scenario);
    remember(fromScenes, execId);
    return {
      exec_id: execId,
      scenario: scenario.label,
      transport: view.transport ?? 'none',
    };
  });

  gladys.onSceneAction(SCENE_ACTIONS.SEND_COMMAND, async (fields = {}) => {
    const device = deviceOfId(fields.device);
    const name = String(fields.command ?? '');
    const asked = yes(fields.discreet) && (name === 'open' || name === 'close');
    const discreet = asked || isDiscreet(device);
    const commands = namedCommand(device, name, { discreet });
    if (!commands) {
      if (asked && namedCommand(device, name)) {
        throw userError('errorNoDiscreet', { name: nameOf(device) });
      }
      throw userError('errorCommand', { name: nameOf(device), command: truncate(name, 30) });
    }
    const execId = await send(device, commands);
    remember(fromScenes, execId);
    return { exec_id: execId, transport: view.transport ?? 'none' };
  });

  gladys.onSceneAction(SCENE_ACTIONS.SET_POSITION, async (fields = {}) => {
    const device = deviceOfId(fields.device);
    const asked = yes(fields.discreet);
    const discreet = asked || isDiscreet(device);
    let commands;
    try {
      commands = positionCommands(device, fields.position, { discreet });
    } catch (error) {
      if (error instanceof RangeError) {
        throw userError('errorValue', { value: truncate(error.message, 60) });
      }
      throw error;
    }
    if (!commands) {
      throw userError(asked ? 'errorNoDiscreet' : 'errorNoPosition', { name: nameOf(device) });
    }
    const execId = await send(device, commands);
    remember(fromScenes, execId);
    return { exec_id: execId, transport: view.transport ?? 'none' };
  });

  gladys.onSceneAction(SCENE_ACTIONS.SET_MY_POSITION, async (fields = {}) => {
    const device = deviceOfId(fields.device);
    let memorize;
    try {
      memorize = memorizeCommands(device, fields.position);
    } catch (error) {
      if (error instanceof RangeError) {
        throw userError('errorValue', { value: truncate(error.message, 60) });
      }
      throw error;
    }
    if (!memorize) {
      throw userError('errorNoMy', { name: nameOf(device) });
    }
    const execId = await send(device, memorize.commands);
    remember(fromScenes, execId);
    return { exec_id: execId, position: memorize.position, transport: view.transport ?? 'none' };
  });

  // --- Widgets ------------------------------------------------------------------------------

  /**
   * The button between stop and close: the one the `button` setting chooses
   * ("My" by default), else the other one the cover has.
   */
  const extraButton = (cover, choice) => {
    const offered = [cover.my && EXTRA_BUTTONS.MY, cover.discreet && EXTRA_BUTTONS.DISCREET].filter(
      Boolean,
    );
    return offered.includes(choice) ? choice : (offered[0] ?? null);
  };

  /** Snapshot of a cover for the widgets. */
  const coverView = (device, settings = {}) => {
    const cover = coverOf(device);
    const ids = idsOf(device);
    const memorized = device.states.get(STATES.MEMORIZED_1);
    const values = Object.fromEntries(deviceValues(device));
    return {
      deviceId: ids.device,
      name: nameOf(device),
      reachable: Boolean(view.transport) && device.available,
      curtain: cover.curtain,
      toggle: cover.toggle,
      state: cover.feedback ? coverStateOf(device, cover) : null,
      moving: isMoving(device),
      position: opennessOf(device, cover.position),
      tilt: opennessOf(device, cover.tilt),
      myPosition:
        cover.position && Number.isFinite(memorized) && memorized >= 0 && memorized <= 100
          ? cover.position.inverted
            ? 100 - memorized
            : memorized
          : null,
      hasStop: Boolean(cover.stop || cover.my),
      hasMy: Boolean(cover.my),
      hasDiscreet: Boolean(cover.discreet),
      discreet: isDiscreet(device),
      extra: extraButton(cover, settings?.button),
      battery: values.battery ?? null,
      batteryLow: values.battery_low === 1 || (values.battery ?? 100) <= 15,
      signal: signalOf(device),
      features: {
        state: ids.feature(FEATURE_KEYS.STATE),
        position: cover.position ? ids.feature(FEATURE_KEYS.POSITION) : null,
      },
    };
  };

  const createdCovers = () =>
    [...view.devices.values()]
      .filter((device) => coverOf(device) && created.has(deviceIdOf(device)))
      .sort((a, b) => nameOf(a).localeCompare(nameOf(b)));

  gladys.onWidgetGet(WIDGETS.COVER, async ({ settings } = {}) => {
    const url = urlsById.get(settings?.device);
    const device = url ? view.devices.get(url) : null;
    return buildCoverWidget(device && coverOf(device) ? coverView(device, settings) : null);
  });

  gladys.onWidgetGet(WIDGETS.OVERVIEW, async ({ settings } = {}) =>
    buildOverviewWidget({
      covers: createdCovers().map((device) => coverView(device)),
      names: settings?.names,
      box: {
        pin: view.pin,
        transport: view.transport,
        degraded: degraded(),
        configured: configured(),
        firmware: view.firmware,
        devices: [...view.devices.values()].filter((device) => created.has(deviceIdOf(device)))
          .length,
        unavailable: [...view.devices.values()]
          .filter((device) => created.has(deviceIdOf(device)) && !device.available)
          .map(nameOf),
      },
    }),
  );

  gladys.onWidgetGet(WIDGETS.SCENARIOS, async ({ settings } = {}) => {
    if (box.cloudConfigured()) {
      await box.refreshScenarios().catch(() => {});
    }
    return buildScenariosWidget({
      scenarios: chooseScenarios(view.scenarios, settings?.names),
      reachable: Boolean(view.transport),
      cloud: box.cloudConfigured(),
    });
  });

  const toast = (error) => {
    const message = truncate(error?.message ?? error, 200);
    return { en: message, fr: message, de: message, es: message };
  };

  gladys.onWidgetAction(WIDGETS.COVER, async (actionKey, params = {}, { settings } = {}) => {
    if (actionKey !== WIDGET_ACTIONS.MY && actionKey !== WIDGET_ACTIONS.DISCREET) {
      return undefined;
    }
    try {
      const device = deviceOfId(settings?.device ?? params.device);
      if (actionKey === WIDGET_ACTIONS.DISCREET) {
        const on = !isDiscreet(device);
        await setDiscreet(device, on);
        return truncateAll(
          t(on ? 'widgetDiscreetEnabled' : 'widgetDiscreetDisabled', { name: nameOf(device) }),
          200,
        );
      }
      const commands = namedCommand(device, actionKey);
      if (!commands) {
        throw userError('errorCommand', { name: nameOf(device), command: actionKey });
      }
      await send(device, commands);
      return truncateAll(t('widgetDone', { name: nameOf(device) }), 200);
    } catch (error) {
      return toast(error);
    }
  });

  gladys.onWidgetAction(WIDGETS.OVERVIEW, async (actionKey) => {
    if (actionKey !== WIDGET_ACTIONS.REFRESH) {
      return undefined;
    }
    try {
      await box.refresh();
      refreshWidgets();
      return t('widgetRefreshed');
    } catch (error) {
      return truncateAll(
        t('widgetRefreshFailed', { reason: reasonOf(error, view.transport) }),
        200,
      );
    }
  });

  gladys.onWidgetAction(WIDGETS.SCENARIOS, async (actionKey, params = {}) => {
    if (!String(actionKey).startsWith(`${WIDGET_ACTIONS.RUN}_`)) {
      return undefined;
    }
    const scenario = view.scenarios.find((item) => item.oid === params.oid);
    if (!scenario) {
      return t('widgetScenarioGone');
    }
    try {
      await runScenario(scenario);
      return truncateAll(t('widgetScenarioRun', { name: scenario.label }), 200);
    } catch (error) {
      return toast(error);
    }
  });

  // --- Lifecycle ---------------------------------------------------------------------------------

  return {
    /** Remember the created devices, then connect to the box. */
    async start() {
      config = normalizeConfig(gladys.config ?? {});
      created.clear();
      (gladys.devices ?? []).forEach(track);
      discreetIds.clear();
      const saved = await storage.read('discreet.json');
      (Array.isArray(saved) ? saved : []).forEach((id) => discreetIds.add(String(id)));
      await box.start(config);
      publishStatus();
    },

    async stop() {
      clearTimeout(offlineTimer);
      widgetRefresh.forEach((slot) => clearTimeout(slot.timer));
      await box.stop();
      states.stop();
    },

    box,
    flushStates: () => states.flush(),
    statusOf,
  };
}
