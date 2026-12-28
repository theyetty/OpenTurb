# How Open Turb works, and how it is tested

## From forecast to bumps

Open Turb has two parts. The **app** on the tablet has the buttons, the radar and the graphs. The **module** runs inside the sim, also when the tablet is
closed. It downloads the weather, works out the turbulence and moves the aircraft.

### 1. The weather

The module downloads the forecast for four points around the aircraft, half a degree apart (about 55 km from north to south), for two hours. It gets wind and temperature at up to 11 heights, and
gusts, sunshine, storm energy and how high the air is being mixed. It downloads again only when you leave that square or that hour.

It uses the sim's clock if that is within the past 24 hours, and live weather otherwise.

### 2. How rough is the air?

Strength is given as EDR, the measure used in aviation forecasts. In this project, below 0.10 is smooth, from there it is light, from 0.20 moderate and from 0.45 severe.

| Cause | Worked out from |
|---|---|
| Wind shear | How fast the wind changes with height and distance |
| Wind over the ground | Wind and gusts at the surface, less with height |
| Warm rising air | Sunshine, and how high the air is being mixed |
| Cloud | Whether the sim says that you are in cloud, how hard it rains there, and the storm energy from the forecast. Without rain it stays light |

A forecast is far too coarse to show single bumps. It decides **which areas** are rough. Open Turb then makes up the rest: patches of about 10 km for wind shear, and all single bumps.

### 3. What would this aircraft feel?

The same gust throws a small Cessna about and hardly moves a 747. From weight, wing area, wingspan, speed and air density, the module
works out how strongly real turbulence would shake your aircraft on average, and sets the gusts to match. That is what 100% means.

### 4. Moving the aircraft

The sim has no way for an add-on to push an aircraft with a force. So just before each step of the flight, the module changes the motion of the aircraft slightly, against
the gust. The sim's own flight model then sees different air over the wing, and turns that into lift. Rolling is added directly,
because real gusts differ from one wing tip to the other. Gusts from ahead and behind change the airspeed.

### 5. Staying safe

- **Checking the controls.** The sim does not always take a change as it was meant. So above 500 ft, the module first nudges each direction very slightly and
  measures what happens. It corrects a known mix-up of units, and leaves alone what it cannot explain.
- **Stopping.** If a push does not end up where it should, it stops at once.
- **Not adding too much.** If the sim reports gusts of its own, it adds only what is missing.

### The radar and the warning

Both look at the same forecast and the same patches that you will fly through, so they match what you will feel. They do not know about cloud,
so the app says so when cloud is what makes it bumpy.

## How it is tested

There are four kinds of test. GitHub runs them all on every pull request.

### 1. Does it work?

`tools/test-all.mjs` runs the real module in a pretend sim: the same file that you install, with invented weather and a simple aircraft. The tests cover takeoff, climb and landing, bad
weather data, lost internet, time acceleration, aircraft of many sizes, and sims that respond in strange ways.

### 2. Is it rough in the right places?

`tools/accuracy/score.mjs` uses 360 reports from real pilots over the United States, in three hours of the 10th of each month of 2026. That is a fixed
rule, so that no day was picked for its result. For each report, Open Turb is put at the same place, height and time, with the forecast for that hour. A pilot reports the worst
of a stretch of flight, so we take the roughest of five points along 40 km, and compare that with what the pilot said.

### 3. Is it as strong as in real life?

`tools/accuracy/airliners.mjs` flies seven airliners through steady light, moderate and severe turbulence, and measures the largest bump in each minute. We compare that with
an estimate from two sources: how each type responds to gusts, from the World Meteorological Organization's [AMDAR](https://community.wmo.int/en/activity-areas/aircraft-based-observations) documents, and how strong gusts were in 39 months of airline flights
([equations 7 and 8](https://doi.org/10.5194/amt-13-1373-2020)). The sizes and weights are public figures for the real aircraft.

### 4. Is it bumpy as often as in real life?

Finding rough air is easy if it is bumpy everywhere. So `tools/accuracy/cruise.mjs` puts Open Turb at cruise at places over the United States that were drawn by lot, in the first week of each month
of 2026, and counts. Airliners meet light turbulence or worse about 14% of the time, and moderate or worse about 1.3%. That is the curve for 20,000 to 45,000 ft that turbulence forecasts are made with
([mean and spread of EDR](https://doi.org/10.5194/amt-13-1373-2020): -2.953 and 0.602 for its logarithm). A change that goes far above that fails the check.

`tools/accuracy/compare.mjs` uses the same places to compare formulas: each is scaled to be bumpy as often as real life, and then tried on the pilot reports. Half of the newer reports are
kept back, and only used once, for the formula that is chosen.

### 5. Can the tests be trusted?

`tools/ci/sabotage.mjs` puts six mistakes into the code on purpose, one at a time, such as gusts that are twice as strong. The tests must notice every one.

### What the tests cannot say

- **They run without the sim.** They cannot say how it feels in the cockpit, or how the flight model of a certain add-on aircraft responds. That needs people who fly.
- **Pilots report by feel,** in aircraft of all sizes, and often a little away from the place they name.
- **The reports are from the United States only.** Europe and the rest of the world use other forecasts, and those are not compared yet.
- **Pilots report mostly when it is rough.** So a change that makes everything rougher finds more of the rough air, and looks better in test 2 than it is. Always look at test 4 too.
- **Steady turbulence is simpler than real life,** where it comes in bursts.

## Where it could get closer to real life

- **Finding more of the rough air.** Open Turb is bumpy in only 38% of the places where pilots reported moderate or worse. Making wind shear much stronger is not the answer:
  twice as strong finds more, but would make cruise moderate or worse about three times as often as in real life. It has to get better at telling where. High ground with a strong wind
  over it may help a little, but that needs more reports to be sure. Looking only at how the wind stretches and turns does worse.
- **Bumpy more often at cruise.** It is light or worse 4% of the time, and 14% in real life. It is closest in winter, and calmest in summer.
- **Stronger peaks.** The largest bumps are 61 to 87% of the estimate.
- **Air over mountains,** which is hard to see in a forecast.
- **Pilot reports from other parts of the world.**

If you have an idea for one of these, see [CONTRIBUTING.md](../CONTRIBUTING.md).
