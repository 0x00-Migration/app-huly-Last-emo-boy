# Huly for Dopame

This port runs the original [Huly Platform v0.7.426](https://github.com/hcengineering/platform/tree/v0.7.426) in a Dopame window. The front end, account service, transactor, workspace worker and collaborator come from Huly; they are not reimplementations of the tracker, document editor or chat.

## Site requirements

The installation target is Linux x86-64. Provide Redpanda (Kafka protocol) and Elasticsearch on site. For local services the default addresses are `127.0.0.1:9092` and `http://127.0.0.1:9200`. To use other addresses, place a `site.json` in the Huly app's data directory (`ACDE_APP_DATA`) before opening Huly:

```json
{
  "redpandaBrokers": "redpanda.example.internal:9092",
  "elasticsearchUrl": "http://elasticsearch.example.internal:9200"
}
```

PostgreSQL replaces CockroachDB; PostgreSQL, MinIO and the Huly services are app-side dependencies. The local gateway uses one origin for Huly's web pages, account requests, live updates and document collaboration. The reference routing and service topology are from [huly-selfhost](https://github.com/hcengineering/huly-selfhost/tree/ca3808a57c83518b971343df7d073753f38796ed).

## Exercise the five contest features

1. Create a local account, create a workspace, and enter it.
2. In Tracker, create a project and an issue with a distinctive title. Open the board, drag the issue into a different status column, and reload to confirm the change.
3. Create a document and open it in two Dopame windows. Enter a different sentence in each window; both sentences must reach the other window without a reload.
4. Open the same channel in both windows. Send a message and a reply from opposite windows. Confirm both arrive live.
5. Search for the issue using words from its title. Open the matching result and check its project and status.

## License

Huly Platform and the migration code are under the [Eclipse Public License 2.0](LICENSE). The packaged third-party programs retain their respective licenses.

## Build

Use Bun 1.4.5 and acdev 0.1.3. After `bun install --frozen-lockfile`, run `bun run package:linux` to assemble the upstream runtime and build the installable `.acde/` directory. The build uses Docker to extract pinned upstream release images; the installed app does not use Docker. Building also requires Go for MinIO and the native tools used by the packaging scripts. A plain `acdev build` by itself does not fetch the native payload.
