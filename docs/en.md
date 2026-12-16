# Somfy TaHoma

## Overview

This integration brings a **Somfy TaHoma box** (TaHoma, TaHoma Switch, TaHoma
Beecon, Connexoon) into Gladys: roller shutters, blinds, screens, awnings,
curtains, roof windows, pergolas, garage doors and gates (io-homecontrol and
RTS), lights, plugs and the sensors of the box.

It reaches the box two ways:

- **on the local network**, through the local API of the Somfy Developer
  Mode: commands and states no longer go through Somfy and keep working
  without internet;
- **through the Somfy cloud**, with the account of the TaHoma app.

Local first by default, the cloud as the fallback. Gladys shows which one is
in use on every device.

The Gladys store already offers an **Overkiz** integration (by cicoub13),
cloud only, which also covers Atlantic Cozytouch, Flexom, Rexel and Hitachi
accounts. This one is dedicated to the Somfy boxes and adds the local mode.

Not affiliated with Somfy.

## Requirements

- Gladys Assistant 5.3.0 or later.
- A TaHoma, TaHoma Switch, TaHoma Beecon or Connexoon box set up in the
  TaHoma app.
- For the local mode: a box compatible with the Developer Mode (not the first
  square TaHoma, not the Connectivity Kit), on the same network as Gladys.
- For the cloud and the TaHoma scenarios: the e-mail and password of the
  TaHoma app.

## Configuration

### TaHoma account

Choose the **region** of your account (Europe for most users), then type the
**e-mail** and **password** of the TaHoma app and save. Gladys logs in once,
then renews its access by itself: Somfy blocks an account that logs in too
often.

The account is optional if you only use the local mode, but it is needed for
the TaHoma scenarios and for the **Enable the local mode** button.

### Local mode

The easiest way: save your account, then press **Enable the local mode**.
Gladys turns the Developer Mode of the box on and creates a token named
“Gladys Assistant”, then switches to the local network.

By hand: in the TaHoma app, **Configure the installation › parameters of the
box**, tap the PIN of the box (like 1234-5678-9012) 7 times to open the
**Developer Mode**, create a token and paste it in **Local token**.

Gladys finds the box on the network by itself (mDNS). Type its **IP
address** only if it does not (another subnet, multicast filtered); a fixed
address in your router is best. **PIN of the box** is only useful for an
account with several boxes.

The **Prefer the local connection** switch of Gladys (on by default) chooses
the channel tried first.

**Poll the devices locally** (off by default): on some box firmware versions,
the box does not read the state of the io-homecontrol motors again by itself, so
covers, lights and plugs can stay wrong, in Gladys as in the TaHoma app. Every 5
to 60 minutes, as you choose, Gladys asks the box to poll them by radio, on the
local network only: the covers with a feedback, the lights and the plugs added
to Gladys (not the sensors), 10 per execution, never a device moving or given a
command less than 2 minutes ago. The **Read states** button of the TaHoma box
widget and a search in the Discover tab do the same on the local network, even
with the setting off. Each poll writes a line in the logs of the integration:
what started it, the devices read and how many are left for the next round. Each
poll adds a “Gladys Assistant (refresh)” entry to the history of the TaHoma app
(one per 10 devices): every 5 minutes, that is about 288 entries a day. Unless
you need it, prefer 15 or 30 minutes.

### Language

Gladys does not tell the integration your language when it scans or runs a
scene: choose the language of the feature names and of the scene errors.

## Usage

### Devices

Open the **Discover** tab: every device of the box that Gladys can show
appears, with the name given in the TaHoma app. Add the ones you want.

| TaHoma device                                                     | In Gladys                                                                                                                                    |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Roller shutter, blind, screen, window, pergola, garage door, gate | Shutter: open / stop / close, position when the motor reports it, slats when it has some                                                     |
| Awning                                                            | Shutter, position = how far out                                                                                                              |
| Curtain                                                           | Curtain                                                                                                                                      |
| One-button opener                                                 | Shutter, open and close press the button                                                                                                     |
| RTS motor                                                         | Shutter without feedback (RTS is one-way)                                                                                                    |
| Light                                                             | Light: on / off, intensity when dimmable                                                                                                     |
| Plug, relay, pool                                                 | Switch                                                                                                                                       |
| Sensors                                                           | Temperature, light, humidity, opening, motion, smoke, water leak, battery and low battery, CO2, power, energy index (kWh), radio signal (io) |

Positions count how open the cover is (100 % = open), like everywhere in
Gladys. The box pushes the changes: nothing is polled, unless you turn on **Poll
the devices locally**.

Batteries: most devices (solar Velux covers, sirens, IO sensors) do not give
a percentage, only a level in words. The integration turns it into an
estimate (good or full 100 %, normal 75 %, medium 50 %, low 15 %, very low
or critical 5 %) and adds a **Low battery** sensor, on when the level is low
or below. A device that already reported a battery after its creation in
Gladys gets these sensors with **Update** in the discovery screen.

Radio signal: each io-homecontrol device gets a **Radio signal** feature (0
to 100 %, as antenna bars in Gladys): the strength of the signal the box
receives from it, measured at each radio exchange. A weak signal can
explain a device that does not answer. A device already created gets it
with **Update** in the Discover tab.

Not handled yet: heating (thermostats, valves, heat pumps), alarms, cameras
and Hue lamps behind the box.

### Transport

Each device shows a **local** or **cloud** badge. An **orange dot** means
the preferred channel does not answer and Gladys uses the other one: the
tooltip says why. Gladys tries the preferred channel again every 5 minutes.

In local mode, nothing leaves your network except the hourly reading of the
TaHoma scenarios when an account is set. In cloud mode, commands and states
go through Somfy.

### Widgets

![The TaHoma cover, TaHoma box and TaHoma scenarios widgets (generated illustration, not a screenshot)](https://raw.githubusercontent.com/William-De71/gladys-somfy-tahoma/main/docs/assets/widgets.en.png)

- **TaHoma cover**: one cover, how open it is, its state, slats, “My”
  position and battery (solar covers), with the open, stop, “My” and close
  buttons. For an io motor: a “Radio signal” line, green from 60 % (Strong),
  orange from 30 % (Medium), red below (Weak), kept when the cover does not
  answer. For a motor offering the discreet mode: a “Discreet mode” line, and
  a **Discreet: on / off** button turning the cover's switch on or off. A
  cover with both “My” and the discreet mode has room for one of the two: the
  **Extra button** setting chooses (“My” by default).
- **Discreet mode of each cover**: a cover whose motor offers low speed gets a
  “Discreet mode” switch (add it to the covers already created with
  **Update** in the Discover tab). While it is on, every command Gladys sends
  to this cover (open, close, position, buttons, scenes) goes at low speed.
  Turn it on in the evening and off in the morning from a scene; it is kept
  across restarts.
- **TaHoma box**: the covers at a glance, the channel in use, the firmware,
  the devices not answering, and a button to read the states again. Gladys
  shows eight cards at most: past that, seven covers are shown (the moving
  and open ones first) and the last card names the others. Setting: the
  covers to show, names separated by commas, in that order.
- **TaHoma scenarios**: your TaHoma scenarios and buttons to run up to four
  of them (setting: names separated by commas).

### Scene triggers

- **A TaHoma command failed**: from Gladys, the TaHoma app or a scenario;
  variables: device name, Overkiz failure code, name of the execution.
- **A TaHoma device stops or resumes answering**: empty battery, power cut,
  out of range.
- **The TaHoma box is lost or back**: no channel reaches it for a minute, or
  Somfy says it is offline.

### Scene actions

- **Run a TaHoma scenario**, by its name. In local mode, its commands are
  replayed on the local network.
- **Send a TaHoma command**: “My”, open, close, stop, identify. “Discreet”
  option to open and close at low speed, like the switch of the TaHoma app.
- **Move a TaHoma cover to a position**: how open in %, with the “Discreet”
  option (low speed). Only for the motors offering this mode in the TaHoma
  app; otherwise Gladys answers that the cover has no discreet mode.
- **Set the “My” position of a TaHoma cover**: saves the favourite position
  in the motor (how open in %, or empty for where it stands now), like the
  TaHoma app. Only for the io motors that allow it: Velux covers have no “My”
  position, so Gladys does not show it for them.

### Scene examples

- When the box is lost → send a message: “The TaHoma box no longer answers”.
- When a command of the living room shutter fails → notify with the failure
  code (an obstacle, a frozen shutter).
- At sunset → run the TaHoma scenario “Good night”.

## Troubleshooting

- **Test the connection** says which channel answers and why the other one
  does not.
- “Somfy refused the e-mail or the password”: check them in the TaHoma app.
  After many failures, Somfy blocks logins for a while: wait before retrying.
- “Box not found on the local network”: type its IP address, check that the
  Developer Mode is still on (a factory reset or some updates turn it off).
- “The box refused the local token”: the token was revoked or belongs to
  another box: press Enable the local mode again or create a new one.
- “The certificate is not the one of a TaHoma box”: the address is not the
  one of your box.
- An RTS motor shows no position: RTS is one-way, the box does not know it.
- Logs: Logs tab of the integration. The radio signal of each io device is
  given there at the first reading, then at each change of strength (a
  warning when it becomes weak). Add `DEBUG=gladys-integration-sdk` to
  the container for the SDK details. Report issues on
  [GitHub](https://github.com/William-De71/gladys-somfy-tahoma/issues).
