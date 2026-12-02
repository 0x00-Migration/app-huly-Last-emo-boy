# Huly for Dopame

This port runs the original [Huly Platform v0.7.426](https://github.com/hcengineering/platform/tree/v0.7.426) in a Dopame window. The front end, account service, transactor, workspace worker and collaborator come from Huly; they are not reimplementations of the tracker, document editor or chat.

## Build and install

If you downloaded the Actions artifact, extract it into a permanent directory on the Linux target. From the directory containing `package.json`, `web/` and `backend/`, run `acdev install`. Keep that directory: acdev links a prebuilt package rather than rebuilding it. Open **Huly** in the Dopame desktop.

To build and install from source on Linux x86-64, install Bun 1.4.5, acdev 0.1.3, Docker, Go, Python 3, Git and the standard Unix build utilities. From the repository:

```sh
bun install --frozen-lockfile
bun run package:linux
acdev install
```

The packaging command extracts pinned upstream release images and stages the native programs. After this step, `acdev install` registers Huly with the local Dopame desktop. Docker and Go are build tools: neither is needed to start the installed application. GitHub Actions also uploads the complete generated `.acde/` package.

## Site requirements

The installation target is Linux x86-64. Provide Redpanda (Kafka protocol) and Elasticsearch on site. Upstream self-host uses Redpanda v24.3.6 and Elasticsearch 7.14.2 with the `ingest-attachment` plugin. For local services the default addresses are `127.0.0.1:9092` and `http://127.0.0.1:9200`. Use site addresses reachable from Huly's own application namespace. If the services are elsewhere, place a `site.json` in Huly's persistent storage before opening the app. On a managed Dopame desktop this is `$XDG_DATA_HOME/acde/storage/app-huly/huly-services/` (the usual data home is `~/.local/share`); in standalone acdev with a disk-backed `ACDE_APP_DATA`, use that directory instead.

```json
{
  "redpandaBrokers": "redpanda.example.internal:9092",
  "elasticsearchUrl": "http://elasticsearch.example.internal:9200"
}
```

On a managed desktop use the site's LAN addresses, not the host's loopback. List all addresses advertised by the Kafka brokers in `redpandaBrokers`, separated by commas. Huly reaches only those brokers and the configured Elasticsearch endpoint through Dopame's system proxy.

The app ships PostgreSQL in place of CockroachDB, MinIO for object storage, and the original Huly services. Two native Rust services are included: HulyKVS for key/value storage and HulyPulse for editing presence and typing events. HulyPulse uses its upstream in-memory backend; Redis is not required. The local gateway uses one origin for Huly's web pages, account requests, live updates and document collaboration. The reference routing and service topology are from [huly-selfhost](https://github.com/hcengineering/huly-selfhost/tree/ca3808a57c83518b971343df7d073753f38796ed).

## Exercise the five contest features

1. Create a local account and a workspace. Leave **Create sample projects and demo content** selected. When the workspace opens, go to **Tracker** and look for the sample issue **HULY-1 · Welcome to Huly!**.
2. In Tracker, create a project with one issue in Backlog and another in Todo. Put a distinctive word in the first issue’s description, not its title. Open the board, drag that issue into Todo, and reload to confirm the change.
3. Create a document. With Huly focused, press **Ctrl+Shift+N** to open a separate Huly window, then open the same document there. Enter a different sentence in each window; both sentences must reach the other window without a reload.
4. Open the same channel in both windows. Send a message and a reply from opposite windows. Confirm both arrive live.
5. From a channel, open Huly’s global search and enter the word from the issue’s description. Open the result and check its title, description and project.

**AI development tool used for this port:** OpenAI Codex.

## License

Huly Platform and the migration code are under the [Eclipse Public License 2.0](LICENSE). The packaged third-party programs retain their respective licenses.
