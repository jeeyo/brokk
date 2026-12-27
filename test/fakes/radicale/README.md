# Radicale for the local stack

Mounted at `/config` in the `radicale` service of `docker-compose.dev.yaml`
(`tomsquest/docker-radicale:3.9.1.1`):

| File                                 | Is                                                                 |
| ------------------------------------ | ------------------------------------------------------------------ |
| `config`                             | `apps/caldav/radicale/config` with `htpasswd_encryption = plain`   |
| `rights-local` (mounted as `rights`) | A `[c5test]` section, then `apps/caldav/radicale/rights` unchanged |
| `users`                              | `owner`, `brokk` and `c5test`, test passwords in plain text        |
| `accounts.ts`                        | The same accounts for tests                                        |

`apps/caldav/src/files.test.ts` checks that `config` differs from the real
one only in the encryption line and that `rights-local` ends with the real
rights file.
