# Release checks

Public release requires 13 passing scratch PPO cases on each qualified configuration and both replay imports on each configuration. A case includes real policy updates, checkpoint-backed continuation, and a browser replay. A lap finish is optional.

## Qualification status

| Target | Track cases | Other checks |
| --- | --- | --- |
| macOS 27.2.1, Apple silicon | 13/13 | Clean setup, both replay imports, browser playback, and two-worker crash recovery passed. |
| Ubuntu 24.04.5 LTS x64 in Docker | 13/13 | Clean setup using the official Linux game build, both replay imports, browser playback, and two-worker crash recovery passed. |
| Windows 11 x64 | Pending | The official Windows game build matches the pinned file hashes. Native setup, training, recovery, and replay still need a Windows test host. |

Both runtime matrices used local replay fixtures from the existing trainer and the official game. The macOS checks also exercised the dashboard controls in a browser and read an official save from compacted LevelDB tables.

## Before publishing

1. Start from a clean clone and an empty data directory on each OS. Follow only the README. Use the official local 0.6.3 game build. If pinned game content differs, confirm the official source and qualify the changed files before updating the lock.
2. Run `npm test` and `npm run acceptance`, then check the viewer in a headed browser with `npm run acceptance -- --headed summer2`. Set `PPO_TRAINER_REPLAY_FIXTURE` and `PPO_GAME_SAVE_FIXTURE` to representative, authorized test data. Test both a game save with a write-ahead log and one with compacted tables. Keep game files and personal replays on authorized local test hosts.
3. Verify that a repeat launch cannot start a second session. Test `PPO_TEST_WORKERS=2`. Test controller restart, interrupted checkpoint writes, abrupt learner exit, occupied ports, a wrong game version, paths with spaces, and import validation. On a restart, confirm the session resumes from the last verified checkpoint and can still be paused and stopped. Run the lifecycle recovery check with `npm run recovery`.
4. Record the actual OS version, architecture, install method, and results. Claim support only for configurations that were tested. Run all 39 cases again when changing the engine or the PPO checkpoint contract. Keep raw reports local if they contain diagnostic paths.
5. Review the complete Git object list and intended published files, including author data, logs and assets. Confirm the code ownership and third-party notices, and resolve how Kodub's mod terms apply to the distribution. Confirm the GitHub owner and repository before the public push.
6. After publication, clone the public URL and confirm the commit, files and setup instructions match the candidate that passed.

Local checks are required before changing the visibility of any GitHub repository.
