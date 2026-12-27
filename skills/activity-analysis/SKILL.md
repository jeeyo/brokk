---
name: activity-analysis
title: Activity analysis
description: Summarise GPX and FIT activity files (runs, hikes, rides): distance, moving time, pace, splits, elevation, heart rate and cadence, in one command.
requires: sandbox
python: lxml==6.1.3, fitdecode==0.11.0, matplotlib==3.11.2
---

# Activity analysis

Use this for any GPX or FIT file the owner attaches (they land in
`uploads/`). Run the script first; do not write your own parser.

```bash
python skills/activity-analysis/activity.py uploads/<file> --tz <owner's time zone>
```

The owner's time zone is the one in "Now:" at the top of your prompt, for
example `--tz Asia/Bangkok`. It prints a short report: when, sport (if the
file says), distance, elapsed and moving time, moving pace and speed,
elevation (gain, loss, lowest, highest), heart rate and cadence (when
recorded), per-kilometre splits (time, pace, climb, average heart rate),
stops, and the fastest and slowest kilometre.

Options:

* `--json`: the same as JSON (with every split), for more work in Python.
* `--split-km 0.5`: shorter or longer splits (default 1).
* `--max-hr 190`: also time in the five heart-rate zones (50-60, 60-70,
  70-80, 80-90 and 90-100 percent of the maximum).
* `--chart out.png`: an elevation and pace chart (matplotlib), saved in
  your files directory.
* Several files at once: one report each, then a short comparison.

Reading the numbers:

* Pace is minutes per kilometre over moving time; a stop is 30 seconds or
  more under 0.5 m/s.
* Elevation gain is smoothed (a 3 m threshold), so it is lower than a
  sum of every small step and closer to what a watch app shows.
* A file with no heart rate or cadence says so: do not guess them.
* Some watches (Zepp/Amazfit among them) record running cadence per foot:
  an average near 80 to 90 means about 160 to 180 steps a minute.
* For a steep trail, compare climbing kilometres with flat or downhill
  ones rather than judging by pace alone.

Answer the owner in plain words from the report: what they did, what went
well, what to work on. Quote only the numbers that matter.
