# Contributing to Open Turb

Thank you for helping. You do not need to write code: flying with it and [reporting](https://github.com/theyetty/OpenTurb/issues/new/choose) what felt right or wrong is just as useful.

## What needs doing

**[Approved issues, waiting for someone](https://github.com/theyetty/OpenTurb/issues?q=is%3Aissue%20is%3Aopen%20label%3Aapproved)**

1. Every problem and idea starts as an [issue](https://github.com/theyetty/OpenTurb/issues/new/choose).
2. If we want it fixed or added, it gets the label `approved`. If not, we say why and close it.
3. Want to work on an approved one? Say so in a comment, so that two people do not do the same.
4. Put `Fixes #` and its number in your pull request. The issue then closes by itself when your work is merged.

Issues with the label `good first issue` are a good place to start. For a small fix, such as a typing mistake, just send it. For anything else, wait for `approved`
first, so that your work is not for nothing.

## What Open Turb is, and is not

Please keep to these when you suggest or change something:

- It adds turbulence only. It does not change the sim's weather or wind.
- It follows real weather, live or from the past 24 hours. No custom weather.
- It stays free, and needs no account.
- It must not download more than it does now. Open-Meteo limits how much each person can download in a day.
- It never claims to be more than an estimate. No "accurate" or "certified".

## Build it

You need Windows, [Node.js](https://nodejs.org) 20.11 or later, Git Bash (part of [Git for Windows](https://gitforwindows.org)), and Microsoft's MSFS 2024 SDK. You do not need Visual Studio, or
the sim itself, to build and test.

**1. Get the SDK.** Either way works:

- Install it from the sim (Developer Mode > Help > SDK Installer), with the samples. Open Turb is made with version 1.8.1.
- Or take only the parts that are needed from Microsoft's own installers, about 275 MB: `node tools/ci/get-sdk.mjs C:/openturb-sdk`

If it is not in `C:\MSFS 2024 SDK`, say where it is, in the same Git Bash window that you use for the rest:

```bash
export MSFS2024_SDK='C:\openturb-sdk'
```

**2. Build and test,** in Git Bash, in the folder of the project:

```bash
bash tools/setup.sh                                   # the first time only
(cd PackageSources/OpenTurbApp && npm run build)      # the app on the tablet
bash tools/build-module.sh                            # the module that moves the aircraft
node tools/test-all.mjs                               # all tests, less than a minute
node tools/package.mjs                                # makes build/package/openturb
```

**3. Try it.** Put `build/package/openturb` in your Community folder in place of the one that is there, and restart the sim.

> **Never add files from Microsoft's SDK to this project.** Its licence does not allow sharing them. `tools/setup.sh` copies them from
> your own SDK, and `.gitignore` keeps them out.

## Where things are

| Part | Where |
|---|---|
| The app on the tablet (TypeScript) | `PackageSources/OpenTurbApp/src` |
| The module: weather, turbulence and moving the aircraft (C++) | `module/OpenTurb.cpp` |
| Tests of the module, in a pretend sim | `tools/test-module.mjs`, `tools/fake-sim.mjs` |
| Comparisons with real life | `tools/accuracy` |
| Checks and releases on GitHub | `.github/workflows`, `tools/ci` |

The module also runs when the tablet is closed. The two talk through messages called `OPENTURB_COMMAND`, `OPENTURB_STATUS`, `OPENTURB_DETAILS`,
`OPENTURB_RADAR` and `OPENTURB_HISTORY`.

To see the app without the sim, run `python -m http.server` in the folder of the project and open
<http://localhost:8000/tools/preview.html>. It has a pretend module. Add `?ground`, `?ahead` or `?diag` to see other situations. The full list is at the top of
that file.

## Changing the turbulence

```bash
node tools/accuracy/score.mjs          # compared with 360 reports from pilots
node tools/accuracy/airliners.mjs      # compared with seven real airliners
node tools/accuracy/cruise.mjs         # is it bumpy as often as in real life?
```

Run them before and after your change, and put the difference in your pull request. The check on GitHub fails if the match with pilots gets clearly worse,
or if it gets bumpy far more often than in real life.

The goal is to get as close to real life as possible. [How the tests work](docs/how-it-works.md#how-it-is-tested) also says where Open Turb is still far off.

Do not make everything rougher to find more rough air. At cruise it should be light or worse about 14% of the time, and moderate or worse about 1.3%.

**To try another formula,** add a line to `tools/accuracy/formulas.mjs` and run `node tools/accuracy/compare.mjs`. It needs no build. It makes every formula equally bumpy at cruise first, so you see
whether yours really knows better where it is rough, and whether that could be luck. Leave the reports for `--final` alone: they are for one last test of a formula that is chosen.

Do not adjust the numbers until these results look good. A change needs a reason from how the air or the aircraft works, and a flight in the sim.

## Style

- Write simple English in the app: short words, no jargon. Many people who fly with it do not have English as their first language.
- In `OpenTurb.cpp`, only write comments that give a unit, such as `// m/s`. Explain the rest in your pull request.
- Add a test for a bug that you fix. It should fail without your fix.

## Using AI

- **You must understand it.** Say in your own words what it changes and why, and be ready to answer questions about it.
- **Keep it short.** We turn down long pull requests if it is not obvious what they change, however good they may be. Split them up.
- **Test it yourself.** "The AI says it works" is not a test.
- **Leave the rest alone.** No tidying up, renaming or new comments in code that your change does not need.

## Your pull request

One change for each pull request. Two fixes are two pull requests.

GitHub builds your change, runs all tests and writes the result in a comment. The first time you contribute, someone has to allow that run, so it may take a while
to start. The link in the comment also has a build that others can try in the sim.

By contributing, you agree that your work is shared under the [MIT licence](LICENSE).

## Making a release

For those who look after the project:

1. Change the version in `module/OpenTurb.cpp`, `PackageSources/OpenTurbApp/src/ModuleLink.ts`, `PackageDefinitions/yetty-openturb.xml`,
   and `PackageSources/OpenTurbApp/package.json` and `package-lock.json`. A test checks that the first four match.
2. Merge that into `master`, and wait until the check is green.
3. Publish a release on GitHub with the version as its tag, such as `1.3.0`. The zip is added a few minutes later.
