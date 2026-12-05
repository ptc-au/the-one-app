// GitHub Sync's group in its page in Settings: which GitHub repos sync with the network, and when each last did.
import { createProjection, For, refresh, Show } from "solid-js";
import { call, changed, Errored, List, Loading, Row, since, Spinner } from "ui";

/** What `github-sync_repos` answers. */
interface Synced {
  readonly app: string | null;
  readonly org: string | null;
  readonly repos: readonly { readonly github: string; readonly repo: string; readonly synced: number | null; readonly error: string | null }[];
}

const synced = createProjection(async () => JSON.parse(await call("github-sync_repos", {})) as Synced);
changed(() => refresh(synced));

const text = (repo: Synced["repos"][number]) =>
  repo.error ? `Couldn't sync: ${repo.error.split("\n\n")[0]}` : repo.synced ? `Synced ${since(repo.synced)}` : "Not synced yet";

export default function Repos() {
  return (
    <Errored heading="Can't say what syncs">
      <Loading fallback={<Spinner delay />}>
        <List>
          <Show when={synced.app} fallback={<Row heading="Not connected to GitHub" text="The network's owner connects its GitHub App." />}>
            <Row heading="GitHub" text={`Every repo it's installed on in ${synced.org} syncs.`} />
            <For each={synced.repos}>{(repo) => <Row heading={repo.github} text={text(repo)} />}</For>
          </Show>
        </List>
      </Loading>
    </Errored>
  );
}
