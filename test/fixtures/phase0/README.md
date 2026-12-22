# Engine format fixtures

Hand-written monitor files and one captured match and alert, which fix the formats the compiler and the notify
script must agree with. The team, monitor and channel names are made up.

| File                                       | What it is                                          |
| ------------------------------------------ | --------------------------------------------------- |
| `lookout.yaml`                             | A monitors file                                     |
| `monitor.acme_usdc_large_transfer.json`    | The engine monitor written by hand for it           |
| `match.json`                               | The match the engine passes to a trigger script     |
| `alert.json`                               | The alert written for that match                    |
| `reload-v2/`                               | A rules snapshot in the hot-reload layout           |

They are the reference the compiler's golden tests compare against; the deliberate differences are listed in
`test/compiler/golden.test.ts`.
