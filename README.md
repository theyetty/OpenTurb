# Open Turb

Free, open-source turbulence for Microsoft Flight Simulator 2024. Open Turb downloads the real weather forecast for where and when you
are flying, works out how rough the air should be, and moves your aircraft to match. You control it from the tablet (EFB) in the cockpit.

**[Download the latest version](https://github.com/theyetty/OpenTurb/releases/latest)**

| Turbulence radar | Diagnostics |
|---|---|
| ![The main page, with a fan-shaped map of light, moderate and severe turbulence ahead of the aircraft](docs/radar.png) | ![The Diagnostics page, with test buttons, a graph and the status of each part](docs/diagnostics.png) |

*The app with example data.*

## What it does

- **Turbulence from real forecasts**, made by national weather services such as the Met Office, DWD, Meteo-France and NOAA
- **Four causes:** wind shear, wind over the ground, warm rising air, and cloud
- **Made for your aircraft:** weight, wing area, wingspan and speed decide how hard it is shaken
- **Turbulence radar:** rough air ahead, from above or from the side. It is not a weather radar and shows no rain or storms
- **A warning up to 10 minutes ahead,** with smoother heights nearby
- **Gentle, Realistic or Extreme,** remembered for each aircraft

It only adds turbulence. It does not change the sim's weather or wind, or any file of the sim.

## Install

1. Download `openturb-….zip` from the [latest version](https://github.com/theyetty/OpenTurb/releases/latest).
2. If you have an older version, delete its folder from your Community folder first. It is called `openturb` or `yetty-openturb`.
   **Never keep both: you would get twice the turbulence.**
3. Unzip it, and put the `openturb` folder in your Community folder.
4. Restart the sim. In the options of the sim, set turbulence to Low.
5. Start a flight, open the tablet and choose Open Turb.

To see that it works, climb above 500 ft, fly straight and level, open **Diagnostics** and press **Moderate**.

## Good to know

- **Live weather and the past 24 hours.** Any other date uses live weather. Custom weather and presets are not supported: the turbulence
  always follows the real weather.
- **It starts above 500 ft.** For the first few seconds it nudges the controls very slightly, to check that the sim responds as expected.
- **It pauses** on the ground, when the sim is paused, and above 4x time acceleration.
- **It needs the internet,** but no account. A 12-hour flight fits within the free downloads for one day.

### Known limits

- It is a forecast. It can miss rough air, or show some where there is none.
- The pattern of rough patches changes on every full hour, so patches on the radar can jump or vanish then.
- Wind shear on approach, as a lasting loss of headwind, is not simulated.
- Not tested enough yet: helicopters, Active Sky and VATSIM.

## Where the weather comes from

Everything is downloaded from [Open-Meteo](https://open-meteo.com). If one forecast fails, the next one that covers the area is used.

| Region | Forecast | Detail |
|---|---|---|
| UK and Ireland | Met Office UK | 2 km |
| Central Europe | DWD ICON-D2 | 2 km |
| Western Europe | Meteo-France AROME | 2.5 km |
| Rest of Europe | DWD ICON-EU | 7 km |
| United States | NOAA HRRR | 3 km |
| Canada | HRDPS | 2.5 km |
| Japan and Korea | JMA MSM | 5 km |
| Everywhere else | DWD ICON Global, then NOAA GFS | 11 and 25 km |

## How it works

1. **How rough is the air?** The forecast gives wind, temperature and more at many heights. From those, Open Turb estimates how rough each area is. The
   single patches and bumps are generated.
2. **What would your aircraft feel?** It works out how strongly real turbulence would shake an aircraft of this weight, wing and speed.
3. **Moving the aircraft.** Just before each step of the flight, it changes the motion of the aircraft slightly. The sim's own flight model turns that into lift.

[More about how it works](docs/how-it-works.md)

## How accurate is it?

**Our goal is to get as close to real life as possible.** It is not there yet, so here is exactly where it stands.

**Is it rough in the right places?** We put Open Turb on a short stretch of flight at the place, height and time of 360 reports from real pilots over the United States. Higher is better:


| | Result | What it means |
|---|---|---|
| Tells rough from smooth | **73%** | Of one rough and one smooth report, how often the rough one gets more turbulence. Guessing would give 50% |
| Finds the rough air | **38%** | How often it is bumpy where pilots reported moderate turbulence or worse |
| Leaves smooth air alone | **89%** | How often it is smooth where pilots reported smooth air |

Note that this does not mean OpenTurb is not accurate. It means there is a difference between what pilots reported versus what OpenTurb saw. This can also be due to bad data or us not collecting enough reports. We are slowly gathering all the PIREP reports and comparing them, as we gather more we will get a better idea of what is wrong/right. This also could mean simply the weather forecast is not accurate. This is why I never expect this to get to 100%. Around 60-75% would be pretty good! 

**Is it bumpy often enough?** Not yet. At cruise, it is light or worse 4% of the time, and moderate or worse 0.5%. The curve that turbulence forecasters use, made from measurements by airliners,
gives 14% and 1.3%. We measured this in a week of every month of 2026, at places over the United States drawn by lot.

**Is it as strong as in a real airliner?** The largest bump in a minute of cruise, compared with an estimate from real airline flights. 100% is as strong as real life:

| | Light turbulence | Moderate | Severe |
|---|---|---|---|
| A320-200 | 83% | 73% | 77% |
| A321-200 | 87% | 76% | 80% |
| A330-300 | 82% | 73% | 76% |
| 737-800 | 61% | 65% | 73% |
| 747-400 | 67% | 72% | 80% |
| 777-200 | 64% | 69% | 77% |
| 777-300ER | 71% | 76% | 85% |

**In short:** it is on the gentle side, and it misses rough air more often than it makes it up. It will never reach 100%: a forecast is not exact, and pilots
judge by feel. But each step closer counts, and these tests run on every change, so everyone can see whether it got better or worse.

[How the tests work, and what they cannot say](docs/how-it-works.md#how-it-is-tested)

## Problems and ideas

- **Something wrong?** [Report a problem](https://github.com/theyetty/OpenTurb/issues/new/choose), with a screenshot of the **Diagnostics** page. It does not show your position.
- **Something missing?** [Suggest a feature](https://github.com/theyetty/OpenTurb/issues/new/choose).
- **Want to help?** See [what is approved and waiting for someone](https://github.com/theyetty/OpenTurb/issues?q=is%3Aissue%20is%3Aopen%20label%3Aapproved), and [CONTRIBUTING.md](CONTRIBUTING.md). Flying with it and telling us how
  it felt helps as much as code.

## Licence and credits

The code is under the [MIT licence](LICENSE). The weather is not part of that:

- Weather data by [Open-Meteo.com](https://open-meteo.com), under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), from the weather services above. Met Office data is under CC BY-SA 4.0.
- Open-Meteo is free for non-commercial use only. If you publish your own version, read [their terms](https://open-meteo.com/en/terms) and keep the credit in the app.

For simulation only. Never use it to plan or fly a real flight. Open Turb is not made, supported or approved by Microsoft or Asobo Studio.
