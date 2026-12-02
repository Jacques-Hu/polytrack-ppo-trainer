# Release checks

Public release requires 13 passing scratch PPO cases on each qualified configuration and both replay imports on each configuration. A case includes real policy updates, checkpoint-backed continuation, and a browser replay. A lap finish is optional.

| Target | Required cases |
| --- | ---: |
| macOS on Apple silicon | 13 |
| Windows 11 x64 | 13 |
| Ubuntu 24.04 x64 | 13 |

1. Start from a clean clone and an empty data directory on each OS. Follow only the README. Use the official local 0.6.3 game build. If pinned game content differs, confirm the official source and qualify the changed files before updating the lock.
2. Run `npm test` and `npm run acceptance -- --headed`. Set `PPO_TRAINER_REPLAY_FIXTURE` and `PPO_GAME_SAVE_FIXTURE` to representative, authorized test data. Test both a game save with a write-ahead log and one with compacted tables. Keep game files and personal replays on authorized local test hosts.
3. Verify that a repeat launch cannot start a second session. Test `PPO_TEST_WORKERS=2`. Test controller restart, interrupted checkpoint writes, abrupt learner exit, occupied ports, a wrong game version, paths with spaces, and import validation. On a restart, confirm the session resumes from the last verified checkpoint and can still be paused and stopped. Run the lifecycle recovery check with `npm run recovery`.
4. Record the actual OS version, architecture, install method, and results. Claim support only for configurations that were tested. Run all 39 cases again when changing the engine or the PPO checkpoint contract. Keep raw reports local if they contain diagnostic paths.
5. Review the complete Git object list and intended published files, including author data, logs and assets. Confirm the code ownership and third-party notices, and resolve how Kodub's mod terms apply to the distribution. Confirm the GitHub owner and repository before the public push.
6. After publication, clone the public URL and confirm the commit, files and setup instructions match the candidate that passed.

Local checks are required before changing the visibility of any GitHub repository.
