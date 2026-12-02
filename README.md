# PolyTrack PPO Trainer

A local dashboard for training PPO policies with an official copy of PolyTrack 0.6.3. Start a new run, pause or resume it, stop and save, and watch saved drives. The replay library also imports full-start recordings from the original trainer and compatible official game saves.

The dashboard supports one active session and up to four simulator workers. Every new run starts with random weights and learns from its own driving. The included tracks are Summer 1–7, Winter 1, 2, 4, and 5, and Desert 3 and 4.

## Setup

You'll need Python 3.12, Node.js 26 with npm, Git, and the extracted desktop build of [PolyTrack 0.6.3 from Kodub](https://kodub.itch.io/polytrack). Choose the game build for your OS and CPU. The setup checks the local game files before using them.

The initial qualification targets are macOS 14+ on Apple silicon, Windows 11 x64, and Ubuntu 24.04 x64. Windows and Linux are pending end-to-end qualification. See [release checks](RELEASE.md) for the tested configurations.

From the root of this repository:

**macOS**

```sh
python3.12 scripts/setup.py --game /Applications/PolyTrack.app
npm run dashboard
```

**Windows PowerShell**

```powershell
py -3.12 scripts/setup.py --game "C:\Games\PolyTrack"
npm.cmd run dashboard
```

**Ubuntu**

```sh
npm ci --ignore-scripts
node node_modules/playwright/cli.js install-deps chromium
python3.12 scripts/setup.py --game "$HOME/Games/PolyTrack"
npm run dashboard
```

The Ubuntu prerequisite command may prompt for permission to install browser libraries. Stop the dashboard before running setup again.

The game path can also point directly to `app.asar`. Setup installs locked dependencies, prepares the local simulation data, and installs Chromium for replay verification. To use a compatible existing Chromium or Chrome, set `PPO_CHROMIUM_PATH` to its executable path and add `--local-browser` to setup. Keep the variable set when launching the dashboard and running the checks.

Open the address printed in the terminal, normally `http://127.0.0.1:8766/`. Leave the terminal running. Use **Pause** or **Stop and save** to end active training. Closing the dashboard service asks the learner to save and pause. The viewer uses loopback port 8765. If a port is occupied, set `PPO_PORT` or `PPO_VIEWER_PORT` before starting and keep the viewer port fixed for saved links.

The trainer runs on the CPU. **PPO updates** counts completed updates that changed policy weights. A checkpoint restores the model, optimizer, training counters, and learner RNG. Driving resumes from a fresh episode. The time budget counts the learner's active time. Unfinished drives can still be replayed.

## Import a replay

Open **Replays → Import a replay** in the dashboard.

- **Trainer recording.** Choose a full-start JSON file from an existing trainer, commonly found under its `replays/dashboard` directory. Supported files include the track ID, native control recording or tick events, and a finish time or an unfinished duration. Imports are capped at five minutes and 5 MB.
- **Official game save.** Close the game. Copy its entire `Local Storage/leveldb` folder, including `CURRENT` and the manifest. Paste the absolute path to the copy into **PolyTrack save folder** and select a recording. Common base folders are `~/Library/Application Support/PolyTrack` on macOS, `%APPDATA%\PolyTrack` on Windows, and `${XDG_CONFIG_HOME:-$HOME/.config}/PolyTrack` on Linux. Use the actual profile location if your installation changes it.

The viewer plays the recorded controls through the local game worker. The import runs locally, reads only the selected data, and reproduces the recording with the browser worker before adding it to the library. Imported recordings appear with their source and do not affect training.

## Local files and checks

User-supplied game files and generated simulation data are stored in ignored `assets/local`. Runs, checkpoints, and replays live in ignored `.local`. Use a local disk. Back up the data directory before changing dependencies or game versions.

```sh
npm test
npm run acceptance
npm run acceptance -- summer2
```

The acceptance script runs isolated sessions, resumes their checkpoints, and exercises replay controls in a browser. It supports `--headed` and generates a local report. Set `PPO_TRAINER_REPLAY_FIXTURE` and `PPO_GAME_SAVE_FIXTURE` to test both imports with existing files. See the [release checklist](RELEASE.md).

## License and attribution

The framework code is under the [MIT License](LICENSE). [Third-party notices](THIRD_PARTY.md) apply to the dependencies separately. PolyTrack is by [Kodub](https://www.kodub.com/). This is an unofficial, noncommercial local tool and is unaffiliated with Kodub or the game's distribution platforms. [Play the official game](https://www.crazygames.com/game/polytrack) · [PolyTrack terms](https://www.kodub.com/terms/polytrack)
