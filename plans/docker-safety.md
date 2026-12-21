# Docker Safety Rules (MANDATORY)

The host machine has pre-existing Docker containers, images, volumes, and networks
that MUST NOT be touched. Snapshot taken 2026-07-08: 45 containers, 48 images,
44 volumes, 15 networks (stored in session scratchpad for verification).

## Naming convention — everything is prefixed

| Resource        | Name                                        |
|-----------------|---------------------------------------------|
| Compose project | `fast-firebird-test`                        |
| Containers      | `fast-firebird-test-fb3` / `-fb4` / `-fb5`  |
| Network         | `fast-firebird-test-net`                    |
| Volumes         | `fast-firebird-test-fb3-data`, etc.         |
| Host ports      | 30503 (FB3), 30504 (FB4), 30505 (FB5) — non-default to avoid clashing with any local 3050 |

## Allowed commands

- `docker compose -p fast-firebird-test -f docker/docker-compose.yml up -d --wait`
- `docker compose -p fast-firebird-test -f docker/docker-compose.yml down -v`
  (the `-v` here removes ONLY volumes declared by this compose project)
- `docker logs fast-firebird-test-fb5`, `docker exec fast-firebird-test-fb5 ...`
- Read-only listing commands (`docker ps`, `docker images`, `docker volume ls`)

- Opt-in FB5 branch-tip server (`fast-firebird-test-fb5snap`, port 30508,
  volume `fast-firebird-test-fb5snap-data`):
  `docker compose -p fast-firebird-test -f docker/docker-compose.yml --profile snapshot up -d --wait fb5snap`
- Throwaway newer FB6 snapshot, pulled BY DIGEST so the cached `6-snapshot`
  tag is not moved, with its data on tmpfs (no volume):
  `docker run -d --rm --name fast-firebird-test-fb6snap --tmpfs /var/lib/firebird/data:uid=0,mode=1777 -p 127.0.0.1:30509:3050 … firebirdsql/firebird@sha256:<digest>`;
  stop with `docker stop fast-firebird-test-fb6snap`

- Native backend tests (`@fast-firebird/native`, experimental): project-owned
  image `fast-firebird-native-test:fb5`, built from `docker/native-test/Dockerfile`
  (`docker build -t fast-firebird-native-test:fb5 docker/native-test`), and
  throwaway `--rm` containers named `fast-firebird-native-test-run-<pid>` on
  `fast-firebird-test-net`, started by `packages/native/scripts/test-docker.sh`.
  No ports are published, no volumes are created (the repo is mounted
  read-only). Remove the image with `docker rmi fast-firebird-native-test:fb5`.

## Forbidden — never run

- `docker system prune`, `docker container prune`, `docker volume prune`,
  `docker network prune`, `docker image prune`
- `docker rm` / `docker rmi` / `docker volume rm` / `docker network rm` on anything
  not named `fast-firebird-test-*`
- Any command that stops/restarts/removes containers not owned by this project
- Binding host port 3050 (may be in use by a local Firebird)

## Cleanup

Only via `scripts/docker-cleanup.sh`, which:
1. Runs `docker compose -p fast-firebird-test -f docker/docker-compose.yml down -v --remove-orphans`
2. Verifies afterwards that it removed only `fast-firebird-test-*` resources
3. Never touches images (the `firebirdsql/firebird` / `jacobalberty/firebird` images
   stay cached; harmless and re-usable)

Test databases live only inside project-owned volumes or `docker/data/` (gitignored).
