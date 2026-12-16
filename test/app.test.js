// The whole integration against the fake Gladys of the SDK and the fake
// Somfy cloud and TaHoma box (test/helpers/fake-overkiz.js): discovery,
// channels and fallback, pushed states, commands, scene triggers and
// actions, widgets, configuration buttons. Nothing leaves 127.0.0.1.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateWidgetContent } from '@gladysassistant/integration-sdk';

import { SCENE_TRIGGER_DATA } from '../src/scenes.js';
import { memoryStorage } from '../src/storage.js';
import {
  BOTH_CONFIG,
  CLOUD_CONFIG,
  device,
  deviceOf,
  DOOR,
  featureOf,
  KITCHEN,
  LAMP,
  lastTransport,
  LIVING,
  LOCAL_CONFIG,
  LOCAL_TOKEN,
  ok,
  PIN,
  PLUG,
  SCREEN,
  setup,
  setValue,
  settle,
  SIREN,
  THERMO,
  until,
  VELUX,
  WIRED_VELUX,
} from './helpers.js';
import { startFakeOverkiz } from './helpers/fake-overkiz.js';

const outputs = (ack) => ok(ack).outputs;
const message = (ack) => ok(ack).message;
const widget = (ack) => ok(ack).content;
const keys = (item) => item.features.map((feature) => feature.external_id.split(':').pop());
const executions = (server, kind) =>
  server.installation.executions.filter((item) => !kind || item.kind === kind);
const stateEvent = (url, states) => ({
  name: 'DeviceStateChangedEvent',
  deviceURL: url,
  deviceStates: states,
});

test('discovery: every device Gladys can show, ids from the deviceURL, never polled', async () => {
  const { fake, stop } = await setup({ create: false });
  try {
    const names = fake.discoveredDevices.map((item) => item.name).sort();
    assert.equal(names.length, 16);
    // The box itself, its radio stacks and the pod are never offered.
    for (const hidden of ['TaHoma', 'IO', 'Zigbee']) {
      assert.ok(!names.includes(hidden), hidden);
    }
    const living = deviceOf(fake, device(LIVING));
    assert.equal(living.external_id, 'ext:test-integration:device:io-1234-5678-9012-12184029');
    assert.equal(living.name, 'Volet séjour');
    assert.equal(living.should_poll, false);
    assert.equal(living.poll_frequency, undefined);
    // `discreet`: the motor offers low speed (setClosureAndLinearSpeed).
    // `signal`: an io motor reports the radio signal the box receives.
    assert.deepEqual(keys(living), ['state', 'position', 'discreet', 'signal']);
    assert.equal(featureOf(living, 'signal').name, 'Signal radio');
    assert.equal(featureOf(living, 'signal').category, 'signal');
    assert.equal(featureOf(living, 'signal').type, 'integer');
    assert.equal(featureOf(living, 'signal').unit, 'percent');
    assert.equal(featureOf(living, 'signal').read_only, true);
    assert.equal(featureOf(living, 'discreet').name, 'Mode discret');
    assert.equal(featureOf(living, 'discreet').read_only, false);
    assert.equal(featureOf(living, 'state').name, 'Ouvrir / fermer');
    assert.deepEqual(living.params, [
      { name: 'TAHOMA_DEVICE_URL', value: LIVING },
      { name: 'TAHOMA_PIN', value: PIN },
    ]);
    // An RTS motor: one-way, no position, no feedback.
    const kitchen = deviceOf(fake, device(KITCHEN));
    assert.deepEqual(keys(kitchen), ['state']);
    assert.equal(featureOf(kitchen, 'state').has_feedback, false);
    assert.deepEqual(keys(deviceOf(fake, device(LAMP))), ['light', 'brightness', 'signal']);
    assert.deepEqual(keys(deviceOf(fake, device(PLUG))), ['switch', 'signal']);
    assert.deepEqual(keys(deviceOf(fake, device(DOOR))), ['contact']);
    assert.deepEqual(keys(deviceOf(fake, device(THERMO))), ['temperature', 'signal']);
    // Batteries reported as a word: a percentage and a low battery flag.
    assert.deepEqual(keys(deviceOf(fake, device(VELUX))), [
      'state',
      'position',
      'battery',
      'battery_low',
      'signal',
    ]);
    assert.equal(featureOf(deviceOf(fake, device(VELUX)), 'battery_low').name, 'Batterie faible');
    assert.deepEqual(keys(deviceOf(fake, device(SIREN))), ['battery', 'battery_low', 'signal']);
    // A wired Velux declares the battery word without ever filling it.
    assert.deepEqual(keys(deviceOf(fake, device(WIRED_VELUX))), ['state', 'position', 'signal']);
    // Every feature carries what the core requires to create it.
    for (const item of fake.discoveredDevices) {
      for (const feature of item.features) {
        for (const field of ['min', 'max', 'read_only', 'has_feedback', 'name']) {
          assert.notEqual(feature[field], undefined, `${item.name} ${field}`);
        }
      }
    }
    // Nothing created yet: no state reaches Gladys.
    assert.equal(fake.lastState(`${device(LIVING)}:position`), undefined);
  } finally {
    await stop();
  }
});

test('local first: mDNS finds the box, states and badges once created', async () => {
  const { fake, app, server, stop } = await setup();
  try {
    await settle(app);
    assert.equal(fake.connectionStatus.connected, true);
    assert.match(fake.connectionStatus.message.fr, /réseau local, 16 appareil/);
    assert.equal(fake.lastState(`${device(LIVING)}:position`), 0);
    assert.equal(fake.lastState(`${device(LIVING)}:state`), -1);
    assert.equal(fake.lastState(`${device(LAMP)}:brightness`), 56);
    assert.equal(fake.lastState(`${device(THERMO)}:temperature`), 24.1);
    assert.equal(fake.lastState(`${device(DOOR)}:contact`), 1);
    assert.equal(fake.lastState(`${device(VELUX)}:battery`), 50);
    assert.equal(fake.lastState(`${device(VELUX)}:battery_low`), 0);
    assert.equal(fake.lastState(`${device(SIREN)}:battery`), 15);
    assert.equal(fake.lastState(`${device(SIREN)}:battery_low`), 1);
    // RTS and RTDS devices are one-way: no radio signal.
    assert.equal(fake.lastState(`${device(LIVING)}:signal`), 98);
    assert.equal(fake.lastState(`${device(PLUG)}:signal`), 70);
    assert.equal(fake.lastState(`${device(KITCHEN)}:signal`), undefined);
    assert.equal(fake.lastState(`${device(DOOR)}:signal`), undefined);
    assert.deepEqual(lastTransport(fake, device(LIVING)), {
      device_external_id: device(LIVING),
      transport: 'local',
    });
    // Everything went to the box; the cloud only for the scenarios.
    const cloudCalls = server.installation.calls.filter((call) => call.kind === 'cloud');
    assert.deepEqual(
      cloudCalls.map((call) => call.path),
      ['actionGroups'],
    );
  } finally {
    await stop();
  }
});

test('events: positions as Gladys counts them, cloud strings cast, availability', async () => {
  const { fake, app, server, stop } = await setup();
  try {
    // A cloud-style value: a string with its type.
    server.push(stateEvent(LIVING, [{ name: 'core:ClosureState', type: 1, value: '30' }]));
    await until(() => fake.lastState(`${device(LIVING)}:position`) === 70);
    server.push(
      stateEvent(VELUX, [{ name: 'core:BatteryDiscreteLevelState', type: 3, value: 'critical' }]),
    );
    await until(() => fake.lastState(`${device(VELUX)}:battery_low`) === 1);
    assert.equal(fake.lastState(`${device(VELUX)}:battery`), 5);
    // A word the integration does not know publishes nothing.
    server.push(
      stateEvent(VELUX, [{ name: 'core:BatteryDiscreteLevelState', type: 3, value: 'weird' }]),
    );
    await settle(app);
    assert.equal(fake.lastState(`${device(VELUX)}:battery`), 5);
    assert.equal(fake.lastState(`${device(VELUX)}:battery_low`), 1);
    await settle(app);
    assert.equal(fake.lastState(`${device(LIVING)}:state`), 0);
    // An event of another box of the account is ignored.
    server.push(
      stateEvent('io://9999-8888-7777/12184029', [
        { name: 'core:ClosureState', type: 1, value: 0 },
      ]),
    );
    server.push(stateEvent(LIVING, [{ name: 'core:StatusState', type: 3, value: 'unavailable' }]));
    await until(() =>
      fake.sceneEvents.some((event) => event.key === 'device_availability_changed'),
    );
    const event = fake.sceneEvents.find((item) => item.key === 'device_availability_changed');
    assert.deepEqual(event.data, {
      device: device(LIVING),
      device_name: 'Volet séjour',
      state: 'unavailable',
    });
    assert.deepEqual(Object.keys(event.data).sort(), [...SCENE_TRIGGER_DATA[event.key]].sort());
    server.push({ name: 'DeviceAvailableEvent', deviceURL: LIVING });
    await until(
      () =>
        fake.sceneEvents.filter((item) => item.key === 'device_availability_changed').length === 2,
    );
  } finally {
    await stop();
  }
});

test('commands: one execution on the box, positions inverted for the motor', async () => {
  const { fake, server, stop } = await setup();
  try {
    ok(await setValue(fake, device(LIVING), 'position', 25));
    ok(await setValue(fake, device(LAMP), 'brightness', 40));
    ok(await setValue(fake, device(PLUG), 'switch', 1));
    ok(await setValue(fake, device(KITCHEN), 'state', -1));
    ok(await setValue(fake, device(LIVING), 'state', 0));
    const sent = executions(server, 'local').map((item) => [
      item.label,
      item.actions[0].deviceURL,
      item.actions[0].commands,
    ]);
    assert.deepEqual(sent, [
      ['Gladys Assistant', LIVING, [{ name: 'setClosure', parameters: [75] }]],
      ['Gladys Assistant', LAMP, [{ name: 'setIntensity', parameters: [40] }]],
      ['Gladys Assistant', PLUG, [{ name: 'on', parameters: [] }]],
      ['Gladys Assistant', KITCHEN, [{ name: 'close', parameters: [] }]],
      ['Gladys Assistant', LIVING, [{ name: 'stop', parameters: [] }]],
    ]);
    const refused = await setValue(fake, device(LIVING), 'position', 140);
    assert.equal(refused.success, false);
    assert.match(refused.error, /hors limites/);
  } finally {
    await stop();
  }
});

test('cloud only: no token, the Somfy cloud, scenarios run by their id', async () => {
  const { fake, app, server, stop } = await setup({ config: CLOUD_CONFIG, mdns: false });
  try {
    await settle(app);
    assert.match(fake.connectionStatus.message.en, /through the Somfy cloud, 16 device/);
    assert.equal(lastTransport(fake, device(LIVING)).transport, 'cloud');
    assert.equal(lastTransport(fake, device(LIVING)).degraded, undefined);
    const output = outputs(await fake.sceneAction('run_scenario', { scenario: 'je pars' }));
    assert.deepEqual(Object.keys(output), ['exec_id', 'scenario', 'transport']);
    assert.equal(output.scenario, 'Je pars');
    assert.equal(output.transport, 'cloud');
    assert.equal(
      executions(server, 'cloud').at(-1).scenario,
      'd1b689e1-4087-473d-b726-d3b24770856f',
    );
    // One login for the whole session.
    assert.equal(server.installation.logins, 1);
    const unknown = await fake.sceneAction('run_scenario', { scenario: 'Nope' });
    assert.equal(unknown.success, false);
    assert.match(unknown.error, /Aucun scénario TaHoma/);
  } finally {
    await stop();
  }
});

test('local scenario: replayed from the actions read on the cloud', async () => {
  const { fake, server, stop } = await setup();
  try {
    const output = outputs(await fake.sceneAction('run_scenario', { scenario: 'Bonjour' }));
    assert.equal(output.transport, 'local');
    const last = executions(server, 'local').at(-1);
    assert.equal(last.label, 'Bonjour');
    assert.deepEqual(last.actions, [
      { deviceURL: KITCHEN, commands: [{ name: 'open', parameters: [] }] },
      { deviceURL: LIVING, commands: [{ name: 'setClosure', parameters: [30] }] },
    ]);
  } finally {
    await stop();
  }
});

test('fallback: a refused token goes to the cloud, degraded, then back to local', async () => {
  const { fake, app, server, stop } = await setup({
    before: (srv) => srv.installation.acceptedLocalTokens.delete(LOCAL_TOKEN),
  });
  try {
    await settle(app);
    const badge = lastTransport(fake, device(LIVING));
    assert.equal(badge.transport, 'cloud');
    assert.equal(badge.degraded, true);
    assert.match(badge.message.fr, /l’API locale ne répond pas \(la box a refusé le jeton local\)/);
    for (const text of Object.values(badge.message)) {
      assert.ok(text.length <= 200);
    }
    assert.match(fake.connectionStatus.message.en, /local API does not answer: the box refused/);
    // The token works again: the preferred channel is taken back.
    server.installation.acceptedLocalTokens.add(LOCAL_TOKEN);
    await until(() => lastTransport(fake, device(LIVING))?.transport === 'local');
    assert.equal(lastTransport(fake, device(LIVING)).degraded, undefined);
  } finally {
    await stop();
  }
});

test('preference: cloud first when Gladys says so, local as the fallback', async () => {
  const { fake, app, server, stop } = await setup({
    config: { ...BOTH_CONFIG, GLADYS_PREFER_LOCAL: false },
  });
  try {
    await settle(app);
    assert.equal(lastTransport(fake, device(LIVING)).transport, 'cloud');
    server.installation.down.cloud = true;
    server.push({ name: 'DeviceAvailableEvent', deviceURL: LIVING }, 'cloud');
    await until(() => lastTransport(fake, device(LIVING))?.transport === 'local');
    assert.equal(lastTransport(fake, device(LIVING)).degraded, true);
  } finally {
    await stop();
  }
});

test('box lost: unreachable badges, status, and the offline / online scene events', async () => {
  const { fake, app, server, stop } = await setup();
  try {
    await settle(app);
    server.installation.down.local = true;
    server.installation.down.cloud = true;
    await until(() => lastTransport(fake, device(LIVING))?.transport === 'unreachable');
    assert.equal(fake.connectionStatus.connected, false);
    assert.match(fake.connectionStatus.message.fr, /Box injoignable\. API locale : pas de réponse/);
    await until(() => fake.sceneEvents.some((event) => event.data.state === 'offline'));
    server.installation.down.local = false;
    server.installation.down.cloud = false;
    await until(() => fake.sceneEvents.some((event) => event.data.state === 'online'));
    const online = fake.sceneEvents.find((event) => event.data.state === 'online');
    assert.deepEqual(online, {
      key: 'box_connection_changed',
      data: { state: 'online', transport: 'local', pin: PIN },
    });
  } finally {
    await stop();
  }
});

test('listener: expired (box rebooted), registered again without dropping the channel', async () => {
  const { fake, app, server, stop } = await setup();
  try {
    await settle(app);
    server.installation.listeners.clear();
    await until(() => server.installation.listeners.size === 1);
    server.push(stateEvent(PLUG, [{ name: 'core:OnOffState', type: 3, value: 'on' }]));
    await until(() => fake.lastState(`${device(PLUG)}:switch`) === 1);
    assert.equal(lastTransport(fake, device(PLUG)).transport, 'local');
  } finally {
    await stop();
  }
});

test('command_failed: one event per failed device, never for a scene action', async () => {
  const { fake, server, stop } = await setup();
  try {
    server.push({
      name: 'ExecutionRegisteredEvent',
      execId: 'exec-1',
      label: 'Volet séjour - Fermer - TaHoma app',
    });
    server.push({
      name: 'ExecutionStateChangedEvent',
      execId: 'exec-1',
      newState: 'FAILED',
      oldState: 'IN_PROGRESS',
      failureType: 'CMDCANCELLED',
      failedCommands: [
        {
          deviceURL: LIVING,
          command: 'close',
          rank: 0,
          failureType: 'WHILEEXEC_BLOCKED_BY_HAZARD',
        },
      ],
    });
    await until(() => fake.sceneEvents.some((event) => event.key === 'command_failed'));
    assert.deepEqual(fake.sceneEvents.find((event) => event.key === 'command_failed').data, {
      device: device(LIVING),
      device_name: 'Volet séjour',
      failure_type: 'WHILEEXEC_BLOCKED_BY_HAZARD',
      label: 'Volet séjour - Fermer - TaHoma app',
    });
    const { exec_id: execId } = outputs(
      await fake.sceneAction('send_command', { device: device(LIVING), command: 'my' }),
    );
    server.push({
      name: 'ExecutionStateChangedEvent',
      execId,
      newState: 'FAILED',
      failedCommands: [{ deviceURL: LIVING, failureType: 'NONEXEC_OTHER' }],
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(fake.sceneEvents.filter((event) => event.key === 'command_failed').length, 1);
    assert.deepEqual(executions(server).at(-1).actions[0].commands, [
      { name: 'my', parameters: [] },
    ]);
    const refused = await fake.sceneAction('send_command', {
      device: device(DOOR),
      command: 'open',
    });
    assert.equal(refused.success, false);
    assert.match(refused.error, /n’accepte pas la commande/);
  } finally {
    await stop();
  }
});

test('enable_local: Developer Mode and token through the cloud, then local', async () => {
  const storage = memoryStorage();
  const { fake, app, server, stop } = await setup({ config: CLOUD_CONFIG, storage });
  try {
    await settle(app);
    assert.equal(lastTransport(fake, device(LIVING)).transport, 'cloud');
    const reply = message(await fake.action('enable_local'));
    assert.match(reply.fr, /Mode local activé : mode développeur allumé sur la box 1234-5678-9012/);
    assert.equal(server.installation.developerMode, true);
    assert.deepEqual(server.installation.localTokens, [
      { label: 'Gladys Assistant', token: 'generated-local-token-42', scope: 'devmode' },
    ]);
    assert.deepEqual(storage.files['local-token.json'], {
      pin: PIN,
      token: 'generated-local-token-42',
    });
    await until(() => lastTransport(fake, device(LIVING))?.transport === 'local');
  } finally {
    await stop();
  }
});

test('enable_local without an account: refused, says what to do', async () => {
  const { fake, stop } = await setup({ config: { language: 'fr' }, create: false });
  try {
    const ack = await fake.action('enable_local');
    assert.equal(ack.success, false);
    assert.match(ack.error.en, /Enter and save your TaHoma account first/);
    assert.match(ack.error.fr, /Saisissez et enregistrez d’abord votre compte TaHoma/);
  } finally {
    await stop();
  }
});

test('enable_local while the token in use reaches the box: local mode already on', async () => {
  const pasted = await setup({ config: LOCAL_CONFIG, create: false });
  try {
    await settle(pasted.app);
    const reply = message(await pasted.fake.action('enable_local'));
    assert.equal(
      reply.fr,
      'Mode local déjà actif : Gladys parle à la box 1234-5678-9012 sur le réseau local avec le jeton actuel.',
    );
  } finally {
    await pasted.stop();
  }
  const refused = await setup({
    config: { ...BOTH_CONFIG, password: 'nope' },
    create: false,
  });
  try {
    await settle(refused.app);
    const reply = message(await refused.fake.action('enable_local'));
    assert.match(
      reply.fr,
      /^Mode local déjà actif : .* Aucun nouveau jeton créé : Somfy a refusé l’e-mail ou le mot de passe\.$/,
    );
    assert.deepEqual(refused.server.installation.localTokens, []);
  } finally {
    await refused.stop();
  }
});

test('configuration buttons: a success is a message, a failure a refusal in every language', async () => {
  const connected = await setup({ create: false });
  try {
    await settle(connected.app);
    const reply = message(await connected.fake.action('test_connection'));
    assert.match(reply.fr, /Connecté à la box 1234-5678-9012 sur le réseau local/);
  } finally {
    await connected.stop();
  }
  const empty = await setup({ config: { language: 'en' }, create: false });
  try {
    const ack = await empty.fake.action('test_connection');
    assert.equal(ack.success, false);
    assert.match(ack.error.en, /Enter your TaHoma account, a local token/);
    assert.deepEqual(Object.keys(ack.error), ['en', 'fr', 'de', 'es']);
  } finally {
    await empty.stop();
  }
  const refused = await setup({ config: { ...CLOUD_CONFIG, password: 'nope' }, create: false });
  try {
    const test = await refused.fake.action('test_connection');
    assert.equal(test.success, false);
    assert.match(test.error.fr, /Box injoignable\. cloud Somfy : Somfy a refusé l’e-mail/);
    const enable = await refused.fake.action('enable_local');
    assert.equal(enable.success, false);
    assert.match(
      enable.error.fr,
      /^Impossible d’activer le mode local : Somfy a refusé l’e-mail ou le mot de passe/,
    );
    assert.match(enable.error.de, /Somfy/);
  } finally {
    await refused.stop();
  }
});

test('TLS: a certificate outside the Overkiz authority is refused, cloud used', async () => {
  const { fake, app, stop } = await setup({ boxCert: 'rogue' });
  try {
    await settle(app);
    const badge = lastTransport(fake, device(LIVING));
    assert.equal(badge.transport, 'cloud');
    assert.match(badge.message.en, /certificate is not the one of a TaHoma box/);
  } finally {
    await stop();
  }
});

test('TLS: the certificate of another box is refused', async () => {
  const { fake, app, stop } = await setup({ boxCert: 'box-9999-8888-7777' });
  try {
    await settle(app);
    assert.equal(lastTransport(fake, device(LIVING)).transport, 'cloud');
  } finally {
    await stop();
  }
});

test('wrong password and no token: unreachable, says the password is refused', async () => {
  const { fake, stop } = await setup({
    config: { ...CLOUD_CONFIG, password: 'nope' },
    create: false,
  });
  try {
    assert.equal(fake.connectionStatus.connected, false);
    assert.match(
      fake.connectionStatus.message.fr,
      /cloud Somfy : Somfy a refusé l’e-mail ou le mot de passe/,
    );
  } finally {
    await stop();
  }
});

test('not configured: asks for an account or a token', async () => {
  const { fake, stop } = await setup({ config: { language: 'en' }, create: false });
  try {
    assert.equal(fake.connectionStatus.connected, false);
    assert.match(fake.connectionStatus.message.en, /Enter your TaHoma account, a local token/);
  } finally {
    await stop();
  }
});

test('restart without mDNS: the address remembered in /data', async () => {
  const storage = memoryStorage();
  const first = await setup({ storage });
  await settle(first.app);
  await first.stop({ keepServer: true });
  assert.equal(storage.files['box.json'].host, '127.0.0.1');
  const second = await setup({ storage, server: first.server, mdns: false });
  try {
    await settle(second.app);
    assert.equal(lastTransport(second.fake, device(LIVING)).transport, 'local');
  } finally {
    await second.stop();
  }
});

test('typed address with a port: no scan needed', async () => {
  const server = await startFakeOverkiz();
  const { fake, app, stop } = await setup({
    server,
    mdns: false,
    config: { ...LOCAL_CONFIG, local_host: `127.0.0.1:${server.localPort}` },
  });
  try {
    await settle(app);
    assert.equal(lastTransport(fake, device(LIVING)).transport, 'local');
    assert.match(fake.connectionStatus.message.en, /local network/);
  } finally {
    await stop();
  }
});

test('widgets: valid contents, My button, scenarios and refresh', async () => {
  const { fake, server, logs, stop } = await setup();
  try {
    for (const [key, settings] of [
      ['cover', { device: device(LIVING) }],
      ['cover', { device: device(KITCHEN) }],
      ['cover', {}],
      ['overview', {}],
      ['scenarios', {}],
      ['scenarios', { names: 'Bonjour, Je pars' }],
    ]) {
      for (const language of ['en', 'fr', 'de', 'es']) {
        const { content } = ok(await fake.widgetGet(key, { settings, language }));
        assert.deepEqual(validateWidgetContent(content), [], `${key} ${language}`);
      }
    }
    const living = widget(await fake.widgetGet('cover', { settings: { device: device(LIVING) } }));
    assert.deepEqual(
      living.components.filter((item) => item.type === 'button').map((item) => item.label.en),
      ['Open', 'Stop', 'My', 'Close'],
    );
    const toast = message(
      await fake.widgetAction(
        'cover',
        'my',
        { device: device(LIVING) },
        {
          settings: { device: device(LIVING) },
        },
      ),
    );
    assert.match(toast.fr, /« My » envoyé à Volet séjour/);
    const scenarios = widget(await fake.widgetGet('scenarios', { settings: { names: 'Bonjour' } }));
    const button = scenarios.components.find((item) => item.type === 'button');
    assert.equal(button.label.fr, 'Bonjour');
    assert.equal(button.action.key, 'run_1');
    ok(await fake.widgetAction('scenarios', button.action.key, button.action.params));
    assert.equal(executions(server, 'local').at(-1).label, 'Bonjour');
    const refreshed = message(await fake.widgetAction('overview', 'refresh', {}));
    assert.match(refreshed.en, /States read again/);
    // On the local API the button asks the box to read the io devices again,
    // except the ones just commanded ("My" to the living room shutter).
    const read = executions(server, 'local').at(-1);
    assert.equal(read.label, 'Gladys Assistant (refresh)');
    assert.equal(
      read.actions.some((action) => action.deviceURL === LIVING),
      false,
    );
    assert.ok(read.actions.some((action) => action.deviceURL === LAMP));
    assert.ok(
      logs.some((line) =>
        /^TaHoma: local read asked \(Read states or scan\): .*; 1 skipped/.test(line),
      ),
    );
    // The other box of the account: its scenario is never listed.
    const all = widget(await fake.widgetGet('scenarios', {}));
    const titles = all.components
      .find((item) => item.type === 'card-list')
      .items.map((item) => item.title);
    assert.deepEqual(titles, ['Bonjour', 'Je pars']);
  } finally {
    await stop();
  }
});

test('screen: closure wins over deployment, like the Home Assistant integration', async () => {
  const { fake, stop } = await setup({ create: false });
  try {
    const screen = deviceOf(fake, device(SCREEN));
    assert.deepEqual(keys(screen), ['state', 'position', 'signal']);
  } finally {
    await stop();
  }
});

test('discovery update: the transport badge comes back, the battery shows in the cover widget', async () => {
  const { fake, app, stop } = await setup();
  try {
    await settle(app);
    // The "Update" of the Discovery screen drops the GLADYS_TRANSPORT params:
    // the badge is sent again even though the channel did not change.
    const before = fake.transports.length;
    const velux = fake.devices.find((item) => item.external_id === device(VELUX));
    await fake.deviceUpdated(structuredClone(velux));
    await until(() => fake.transports.length > before);
    assert.deepEqual(lastTransport(fake, device(VELUX)), {
      device_external_id: device(VELUX),
      transport: 'local',
    });
    const status = (content) =>
      content.components
        .find((item) => item.type === 'status')
        .items.map((item) => [item.label.fr, item.value, item.color]);
    const solar = widget(await fake.widgetGet('cover', { settings: { device: device(VELUX) } }));
    assert.deepEqual(status(solar).at(-2), ['Batterie', '50 %', 'success']);
    // The radio signal comes last, coloured by the steps of the box.
    const [label, value, color] = status(solar).at(-1);
    assert.deepEqual([label, value.fr, color], ['Signal radio', 'Fort (82 %)', 'success']);
    const wired = widget(
      await fake.widgetGet('cover', { settings: { device: device(WIRED_VELUX) } }),
    );
    assert.equal(
      status(wired).some(([label]) => label === 'Batterie'),
      false,
    );
  } finally {
    await stop();
  }
});

test('radio signal in the logs: every io device once, then the changes of strength', async () => {
  const { app, server, logs, stop } = await setup();
  try {
    await settle(app);
    const summaries = logs.filter((line) => line.includes('radio signal of the io devices'));
    assert.equal(summaries.length, 1);
    assert.match(
      summaries[0],
      /^TaHoma: radio signal of the io devices: Capteur soleil 44%, Velux bureau 58%, Prise piscine 70%, Porte de garage 80%, Velux salon 82%, /,
    );
    const changes = () => logs.filter((line) => line.startsWith('TaHoma: radio signal of Volet'));
    const signal = (value) =>
      server.push(stateEvent(LIVING, [{ name: 'core:RSSILevelState', type: 2, value }]));
    signal(50);
    await until(() => changes().length === 1);
    assert.equal(changes()[0], 'TaHoma: radio signal of Volet séjour: 98% -> 50%');
    // Within the same strength: nothing; the next change starts from 50%.
    signal(45);
    signal(20);
    await until(() => changes().length === 2);
    assert.equal(changes()[1], 'TaHoma: radio signal of Volet séjour: 50% -> 20%');
    signal(90);
    await until(() => changes().length === 3);
    assert.equal(changes()[2], 'TaHoma: radio signal of Volet séjour: 20% -> 90%');
  } finally {
    await stop();
  }
});

test('Velux: no "My" position, line, button nor command', async () => {
  const { fake, stop } = await setup();
  try {
    const solar = widget(await fake.widgetGet('cover', { settings: { device: device(VELUX) } }));
    assert.deepEqual(
      solar.components.filter((item) => item.type === 'button').map((item) => item.label.en),
      ['Open', 'Stop', 'Close'],
    );
    const labels = solar.components
      .find((item) => item.type === 'status')
      .items.map((item) => item.label.en);
    assert.equal(labels.includes('“My” position'), false);
    const refused = await fake.sceneAction('send_command', {
      device: device(VELUX),
      command: 'my',
    });
    assert.equal(refused.success, false);
    assert.match(refused.error, /n’accepte pas la commande/);
  } finally {
    await stop();
  }
});

test('set_my_position: saved in the motor, inverted like the position, read back', async () => {
  const { fake, server, stop } = await setup();
  try {
    const set = outputs(
      await fake.sceneAction('set_my_position', { device: device(LIVING), position: 30 }),
    );
    assert.equal(set.position, 30);
    assert.equal(set.transport, 'local');
    assert.deepEqual(executions(server).at(-1).actions[0].commands, [
      { name: 'setMemorized1Position', parameters: [70] },
      { name: 'refreshMemorized1Position', parameters: [] },
    ]);
    // Empty: where the cover stands (closed in the fixture).
    const here = outputs(await fake.sceneAction('set_my_position', { device: device(LIVING) }));
    assert.equal(here.position, 0);
    assert.deepEqual(executions(server).at(-1).actions[0].commands[0], {
      name: 'setMemorized1Position',
      parameters: [100],
    });
    for (const [fields, error] of [
      [{ device: device(VELUX) }, /pas de position « My »/],
      [{ device: device(WIRED_VELUX), position: 50 }, /pas de position « My »/],
      [{ device: device(KITCHEN), position: 50 }, /pas de position « My »/],
      [{ device: device(LIVING), position: 150 }, /hors limites/],
    ]) {
      const refused = await fake.sceneAction('set_my_position', fields);
      assert.equal(refused.success, false);
      assert.match(refused.error, error);
    }
  } finally {
    await stop();
  }
});

test('discreet: low speed closure like the TaHoma app, only where the motor offers it', async () => {
  const { fake, server, stop } = await setup();
  try {
    const last = () => executions(server).at(-1).actions[0].commands;
    ok(
      await fake.sceneAction('send_command', {
        device: device(LIVING),
        command: 'open',
        discreet: true,
      }),
    );
    assert.deepEqual(last(), [{ name: 'setClosureAndLinearSpeed', parameters: [0, 'lowspeed'] }]);
    ok(
      await fake.sceneAction('send_command', {
        device: device(LIVING),
        command: 'close',
        discreet: 'true',
      }),
    );
    assert.deepEqual(last(), [{ name: 'setClosureAndLinearSpeed', parameters: [100, 'lowspeed'] }]);
    // Stop and "My" ignore the option.
    ok(
      await fake.sceneAction('send_command', {
        device: device(LIVING),
        command: 'my',
        discreet: true,
      }),
    );
    assert.deepEqual(last(), [{ name: 'my', parameters: [] }]);
    ok(
      await fake.sceneAction('set_position', {
        device: device(LIVING),
        position: 30,
        discreet: true,
      }),
    );
    assert.deepEqual(last(), [{ name: 'setClosureAndLinearSpeed', parameters: [70, 'lowspeed'] }]);
    ok(await fake.sceneAction('set_position', { device: device(LIVING), position: 30 }));
    assert.deepEqual(last(), [{ name: 'setClosure', parameters: [70] }]);
    for (const [key, fields, error] of [
      ['send_command', { device: device(VELUX), command: 'open', discreet: true }, /mode discret/],
      ['set_position', { device: device(VELUX), position: 50, discreet: true }, /mode discret/],
      ['set_position', { device: device(KITCHEN), position: 50 }, /ne peut pas aller/],
      ['set_position', { device: device(LIVING), position: '' }, /hors limites/],
      ['set_position', { device: device(LIVING), position: 101 }, /hors limites/],
    ]) {
      const refused = await fake.sceneAction(key, fields);
      assert.equal(refused.success, false, JSON.stringify(fields));
      assert.match(refused.error, error);
    }
  } finally {
    await stop();
  }
});

test('discreet switch: every command of the cover at low speed, kept in /data', async () => {
  const storage = memoryStorage();
  const first = await setup({ storage });
  try {
    const { fake, app, server } = first;
    await settle(app);
    const last = () => executions(server).at(-1).actions[0].commands;
    const switchId = `${device(LIVING)}:discreet`;
    assert.equal(fake.lastState(switchId), 0);
    ok(await setValue(fake, device(LIVING), 'discreet', 1));
    await app.flushStates();
    assert.equal(fake.lastState(switchId), 1);
    assert.deepEqual(storage.files['discreet.json'], [device(LIVING)]);
    ok(await setValue(fake, device(LIVING), 'state', 1));
    assert.deepEqual(last(), [{ name: 'setClosureAndLinearSpeed', parameters: [0, 'lowspeed'] }]);
    ok(await setValue(fake, device(LIVING), 'position', 25));
    assert.deepEqual(last(), [{ name: 'setClosureAndLinearSpeed', parameters: [75, 'lowspeed'] }]);
    ok(await setValue(fake, device(LIVING), 'state', 0));
    assert.deepEqual(last(), [{ name: 'stop', parameters: [] }]);
    // A scene action without the option follows the switch.
    ok(await fake.sceneAction('send_command', { device: device(LIVING), command: 'close' }));
    assert.deepEqual(last(), [{ name: 'setClosureAndLinearSpeed', parameters: [100, 'lowspeed'] }]);
    // The other covers are not concerned.
    ok(await setValue(fake, device(SCREEN), 'state', 1));
    assert.notEqual(last()[0].name, 'setClosureAndLinearSpeed');
  } finally {
    await first.stop();
  }
  // Restarted: still on.
  const second = await setup({ storage });
  try {
    const { fake, app, server } = second;
    await settle(app);
    await app.flushStates();
    assert.equal(second.fake.lastState(`${device(LIVING)}:discreet`), 1);
    ok(await setValue(fake, device(LIVING), 'state', -1));
    assert.deepEqual(executions(server).at(-1).actions[0].commands, [
      { name: 'setClosureAndLinearSpeed', parameters: [100, 'lowspeed'] },
    ]);
    ok(await setValue(fake, device(LIVING), 'discreet', 0));
    assert.equal(storage.files['discreet.json'], undefined);
    ok(await setValue(fake, device(LIVING), 'state', -1));
    assert.deepEqual(executions(server).at(-1).actions[0].commands, [
      { name: 'close', parameters: [] },
    ]);
  } finally {
    await second.stop();
  }
});

test('cover widget: discreet line, and the extra button chosen in the settings', async () => {
  const { fake, server, stop } = await setup();
  try {
    const content = async (settings) =>
      widget(await fake.widgetGet('cover', { settings: { device: device(LIVING), ...settings } }));
    const line = (item) =>
      item.components
        .find((component) => component.type === 'status')
        .items.find((row) => row.label.fr === 'Mode discret');
    const buttons = (item) => item.components.filter((component) => component.type === 'button');
    const keys = (item) => buttons(item).map((button) => button.action?.key ?? button.value);
    // "My" by default, an old boolean setting changes nothing.
    const plain = await content({ discreet: true });
    assert.equal(line(plain).value.fr, 'Désactivé');
    assert.deepEqual(keys(plain), [1, 0, 'my', -1]);
    const quiet = await content({ button: 'discreet' });
    assert.deepEqual(keys(quiet), [1, 0, 'discreet', -1]);
    assert.equal(buttons(quiet)[2].label.fr, 'Discret : non');
    for (const language of ['en', 'fr', 'de', 'es']) {
      const { content: raw } = ok(
        await fake.widgetGet('cover', {
          settings: { device: device(LIVING), button: 'discreet' },
          language,
        }),
      );
      assert.deepEqual(validateWidgetContent(raw), [], language);
    }
    // The button turns the switch of the cover: kept, shown everywhere.
    const press = async () =>
      message(
        await fake.widgetAction(
          'cover',
          'discreet',
          { device: device(LIVING) },
          { settings: { device: device(LIVING), button: 'discreet' } },
        ),
      );
    assert.match((await press()).fr, /Mode discret activé pour Volet séjour/);
    const on = await content({ button: 'discreet' });
    assert.equal(line(on).value.fr, 'Activé');
    assert.equal(buttons(on)[2].label.fr, 'Discret : oui');
    assert.equal(line(await content({})).value.fr, 'Activé');
    // Open and close follow the switch.
    ok(await setValue(fake, device(LIVING), 'state', -1));
    assert.deepEqual(executions(server).at(-1).actions[0].commands, [
      { name: 'setClosureAndLinearSpeed', parameters: [100, 'lowspeed'] },
    ]);
    assert.match((await press()).fr, /Mode discret désactivé pour Volet séjour/);
    assert.equal(line(await content({})).value.fr, 'Désactivé');
    // No low speed: no line, "My" whatever the setting.
    const solar = widget(
      await fake.widgetGet('cover', { settings: { device: device(VELUX), button: 'discreet' } }),
    );
    assert.equal(line(solar), undefined);
    assert.equal(
      buttons(solar).some((button) => button.action?.key === 'discreet'),
      false,
    );
  } finally {
    await stop();
  }
});

const refreshRounds = (server) =>
  executions(server).filter((item) => item.label === 'Gladys Assistant (refresh)');
const urlsOf = (round) => round.actions.map((action) => action.deviceURL).sort();
const GARAGE = 'io://1234-5678-9012/1166863';

test('local_refresh: the box reads the io covers, lights and plugs again, quietly', async () => {
  const { fake, app, server, logs, stop } = await setup({
    config: { ...BOTH_CONFIG, local_refresh: '5' },
    timings: { firstRefreshMs: 30, refreshUnitMs: 40 },
  });
  try {
    await until(() => refreshRounds(server).length > 0);
    const [round] = refreshRounds(server);
    assert.equal(round.kind, 'local');
    // Covers with a feedback, the light and the plug added to Gladys that
    // take advancedRefresh: not the sensors, the valve, RTS or the solar Velux.
    assert.deepEqual(urlsOf(round), [LAMP, PLUG, GARAGE, LIVING, WIRED_VELUX, SCREEN].sort());
    for (const action of round.actions) {
      assert.deepEqual(action.commands, [{ name: 'advancedRefresh', parameters: ['advanced'] }]);
    }
    // A device that does not answer: no command_failed at every round.
    server.push({
      name: 'ExecutionStateChangedEvent',
      execId: round.execId,
      newState: 'FAILED',
      failedCommands: [{ deviceURL: LIVING, failureType: 'NONEXEC_OTHER' }],
    });
    await settle(app, 150);
    assert.equal(fake.sceneEvents.filter((event) => event.key === 'command_failed').length, 0);
    // A moving cover and a light just switched on wait for the next round.
    server.push(stateEvent(LIVING, [{ name: 'core:MovingState', type: 6, value: true }]));
    ok(await setValue(fake, device(LAMP), 'light', 1));
    const seen = refreshRounds(server).length;
    await until(() => refreshRounds(server).length > seen + 1);
    const later = refreshRounds(server).at(-1);
    assert.deepEqual(urlsOf(later), [PLUG, GARAGE, WIRED_VELUX, SCREEN].sort());
    // Every round says in the logs what the box reads, and what waits.
    assert.ok(
      logs.some((line) =>
        /^TaHoma: periodic local read \(every 5 min\): the box reads 6 io device\(s\) by radio: .*Porte de garage/.test(
          line,
        ),
      ),
    );
    assert.ok(
      logs.some((line) =>
        /^TaHoma: periodic local read \(every 5 min\): the box reads 4 io device\(s\) by radio: .*; 2 skipped, moving or commanded/.test(
          line,
        ),
      ),
    );
    // Nothing of it through the cloud.
    assert.equal(
      refreshRounds(server).some((item) => item.kind === 'cloud'),
      false,
    );
  } finally {
    await stop();
  }
});

test('local_refresh: off by default, never on the cloud, follows the settings', async () => {
  const timings = { firstRefreshMs: 30, refreshUnitMs: 40 };
  const off = await setup({ timings });
  try {
    await settle(off.app, 300);
    assert.equal(refreshRounds(off.server).length, 0);
    // Turned on in the Configuration tab: no reconnection, a round soon.
    await off.fake.configUpdated({ ...BOTH_CONFIG, local_refresh: '15' });
    await until(() => refreshRounds(off.server).length > 0);
    assert.equal(
      off.server.installation.calls.filter((call) => call.path === 'events/register').length,
      1,
    );
    // Turned off again: no more rounds.
    await off.fake.configUpdated({ ...BOTH_CONFIG, local_refresh: 'off' });
    await settle(off.app, 100);
    const count = refreshRounds(off.server).length;
    await settle(off.app, 400);
    assert.equal(refreshRounds(off.server).length, count);
  } finally {
    await off.stop();
  }
  const cloud = await setup({ config: { ...CLOUD_CONFIG, local_refresh: '5' }, timings });
  try {
    await settle(cloud.app, 300);
    assert.equal(refreshRounds(cloud.server).length, 0);
  } finally {
    await cloud.stop();
  }
});
