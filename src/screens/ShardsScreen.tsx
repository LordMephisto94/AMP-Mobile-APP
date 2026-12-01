import { formatMb } from "../lib/units";
import { Clipboard, Image, signal, Text, View } from "nsh";
import { artworkUrl } from "../api/artwork";
import { AmpError } from "../api/client";
import { purgeShard, restoreShard } from "../api/manage";
import {
  connectAddress,
  getAllShardEndpoints,
  getShardState,
  listShards,
  type ShardPowerAction,
  shardPower,
} from "../api/shards";
import { filesMissing, getSpireUsage } from "../api/spires";
import { type DeployedShard, type ShardState, stateLabel, stateTone } from "../api/types";
import { AmpBanner, StatusBadge, toneStatus } from "../components/AmpBanner";
import { Screen } from "../components/backdrop";
import { Dropdown, MoreButton } from "../components/Dropdown";
import { MainMenu } from "../components/MainMenu";
import { powerItems } from "../components/powerMenu";
import { confirm } from "../components/Confirm";
import { AppPage, ErrorText, Pill, PrimaryButton, SecondaryButton } from "../components/ui";
import { poll } from "../lib/poll";
import { dateOf } from "../components/analyticsUi";
import { nav } from "../state/nav";
import { clientFor, locked, serverById } from "../state/servers";
import { sessionRejected } from "../lib/session";
import { priv, Private } from "../lib/privacy";
import { Icon } from "../components/Icon";

/** How often the list refreshes while it is on screen. */
const LIST_REFRESH_MS = 60_000;

/** After a purge is accepted: the waits between looks at whether it happened. */
const PURGE_LOOKS_MS = [1_000, 2_000, 4_000, 8_000, 15_000];

const purgeProblem = (message: string) => `AMP reported a problem: ${message.trim().replace(/\.+$/, "")}. Its files may already be removed.`;

/** The instances (shards) on one server, as the panel shows them: artwork, state, CPU and RAM. */
export function ShardsScreen(props: { serverId: string }) {
  const server = serverById(props.serverId);
  const shards = signal<DeployedShard[] | null>(null);
  const deleted = signal<DeployedShard[]>([]);
  const showDeleted = signal(false);
  const working = signal<string | null>(null);
  /** Purges under way, and why one failed, by shard id. */
  const purging = signal<Record<string, boolean>>({});
  const deletedErrors = signal<Record<string, string>>({});
  /** Purges that may have removed files before failing, and instances whose files are gone. */
  const purgeUnsure = signal<Record<string, boolean>>({});
  const filesGone = signal<Record<string, boolean>>({});
  const setDeletedError = (id: string, message: string) => deletedErrors.set({ ...deletedErrors(), [id]: message });
  const states = signal<Record<string, ShardState>>({});
  /** Where players connect, by shard id. */
  const addresses = signal<Record<string, string>>({});
  const error = signal<string | null>(null);
  const refreshing = signal(false);

  let loadSeq = 0;
  const load = async () => {
    const mine = ++loadSeq;
    try {
      const client = clientFor(props.serverId);
      const everything = await listShards(client, true);
      if (mine !== loadSeq) return; // a newer load started: its answer wins
      const all = everything.filter((s) => !s.deleted);
      deleted.set(everything.filter((s) => s.deleted));
      shards.set(all);
      error.set(null);
      // One state read per shard; a shard whose state fails keeps its last one.
      const results = await Promise.allSettled(all.map((s) => getShardState(client, s.id)));
      if (mine !== loadSeq) return; // a newer load started: its answer wins
      const next = { ...states() };
      results.forEach((r, i) => {
        if (r.status === "fulfilled") next[all[i].id] = r.value;
      });
      states.set(next);
      // Connect addresses in one call; the list works without them.
      getAllShardEndpoints(client)
        .then((all) => {
          const found: Record<string, string> = {};
          for (const [id, endpoints] of Object.entries(all ?? {})) {
            const a = Array.isArray(endpoints) ? connectAddress(endpoints) : null;
            if (a) found[id] = a.display;
          }
          addresses.set(found);
        })
        .catch(() => {});
    } catch (e) {
      if (e instanceof AmpError && e.isUnauthorized) {
        await sessionRejected(props.serverId);
        return;
      }
      error.set((e as Error).message);
    }
  };

  // Refresh while this page is the one showing.
  const onTop = () => {
    const top = nav.routes().at(-1);
    return top?.name === "shards" && top.serverId === props.serverId;
  };
  poll(load, LIST_REFRESH_MS, onTop);

  const restore = async (shard: DeployedShard) => {
    if (working()) return;
    working.set(shard.id);
    setDeletedError(shard.id, "");
    try {
      const gone = await missing(shard);
      if (gone || purgeUnsure()[shard.id]) {
        const choice = await confirm({
          title: `Restore ${shard.displayName || shard.name || shard.id}?`,
          message: gone
            ? "AMP's last disk scan found none of its files. Restoring brings back an instance without its game files or saves."
            : "A permanent delete was tried and failed, so some or all of its files may already be gone.",
          icon: "warning",
          tone: "danger",
          actions: [{ id: "restore-anyway", label: "Restore anyway", tone: "danger" }],
        });
        if (choice !== "restore-anyway") return;
      }
      await restoreShard(clientFor(props.serverId), shard.id);
      await load();
    } catch (e) {
      setDeletedError(shard.id, e instanceof AmpError && e.status === 403 ? "Your account isn't allowed to restore instances." : `Not restored: ${(e as Error).message}`);
    } finally {
      working.set(null);
    }
  };

  const purge = async (shard: DeployedShard) => {
    const label = shard.displayName || shard.name || shard.id;
    const action = await confirm({
      title: `Permanently delete ${label}?`,
      message: "This removes its files, snapshots and history from the machine. It can't be undone.",
      icon: "warning",
      tone: "danger",
      actions: [{ id: "purge", label: "Delete forever", tone: "danger" }],
    });
    if (action !== "purge" || purging()[shard.id]) return;
    purging.set({ ...purging(), [shard.id]: true });
    setDeletedError(shard.id, "");
    try {
      const client = clientFor(props.serverId);
      // What the state says now, so an old error isn't taken for this purge's.
      const before = await getShardState(client, shard.id).catch(() => null);
      // From here until AMP says otherwise, some of the files may be gone.
      purgeUnsure.set({ ...purgeUnsure(), [shard.id]: true });
      await purgeShard(client, shard.id);
      // Accepted isn't done: the machine deletes the files next, and a failure there keeps
      // the instance. Follow it until it's gone, says why not, or takes too long.
      for (const wait of PURGE_LOOKS_MS) {
        await new Promise((done) => setTimeout(done, wait));
        if (!onTop() || locked()) return;
        await load();
        if (!deleted().some((d) => d.id === shard.id)) return;
        const now = await getShardState(client, shard.id).catch(() => null);
        if (now?.lastErrorMessage && now.lastErrorMessage !== before?.lastErrorMessage) {
          setDeletedError(shard.id, purgeProblem(now.lastErrorMessage));
          return;
        }
      }
      setDeletedError(shard.id, "AMP accepted this but hasn't removed it yet. If it stays, Activity says why.");
    } catch (e) {
      if (e instanceof AmpError && e.isUnauthorized) {
        await sessionRejected(props.serverId);
        return;
      }
      // Refused before anything was touched; any other failure may have come part-way.
      const refused = e instanceof AmpError && [400, 403, 404].includes(e.status);
      if (refused) purgeUnsure.set({ ...purgeUnsure(), [shard.id]: false });
      setDeletedError(
        shard.id,
        e instanceof AmpError && e.status === 403
          ? "Your account isn't allowed to delete instances."
          : refused
            ? `Not deleted: ${(e as Error).message}`
            : purgeProblem((e as Error).message),
      );
    } finally {
      purging.set({ ...purging(), [shard.id]: false });
    }
  };

  /** Whether a deleted instance's files are gone from its machine; false when that can't be told. */
  const missing = async (shard: DeployedShard) => {
    if (!shard.spireId) return false;
    const report = await getSpireUsage(clientFor(props.serverId), shard.spireId).catch(() => null);
    return filesMissing(report, shard);
  };

  const toggleDeleted = () => {
    showDeleted.set(!showDeleted());
    if (!showDeleted()) return;
    for (const shard of deleted()) {
      missing(shard).then((gone) => filesGone.set({ ...filesGone(), [shard.id]: gone })).catch(() => {});
    }
  };

  /** Runs a control from a card's menu, then looks again soon to catch the state change. */
  const power = async (shard: DeployedShard, action: ShardPowerAction) => {
    working.set(shard.id);
    error.set(null);
    try {
      await shardPower(clientFor(props.serverId), shard.id, action);
      await load();
      // Only while this page still shows and the app is unlocked: a late look after leaving
      // (or signing out) would ask a server for nothing, or send the user to sign in.
      for (const delay of [2_000, 6_000, 15_000]) setTimeout(() => onTop() && !locked() && load(), delay);
    } catch (e) {
      error.set(e instanceof AmpError && e.status === 403 ? "Your account isn't allowed to do that." : (e as Error).message);
    } finally {
      working.set(null);
    }
  };

  const pullToRefresh = async () => {
    refreshing.set(true);
    await load();
    refreshing.set(false);
  };

  const name = server?.name ?? "Server";
  const host = server?.serverUrl.replace(/^https?:\/\//, "") ?? "";
  const running = () => Object.values(states()).filter((s) => stateTone(s) === "running").length;

  return (
    <AppPage title={name} subtitle={priv(host)} right={<MainMenu serverId={props.serverId} current="shards" />}>
      <Screen refreshing={refreshing()} onRefresh={pullToRefresh}>
        <AmpBanner
          title={name}
          subtitle={shards() ? `${running()} of ${shards()!.length} running · ${priv(host)}` : priv(host)}
          status={error() ? "danger" : shards() ? "online" : "offline"}
          statusLabel={error() ? "Unreachable" : shards() ? "Online" : "Connecting"}
        />

        <View class="w-full max-w-7xl gap-4 self-center p-4 pb-[calc(env(safe-area-inset-bottom)+24px)]">
          <If when={error()}>
            {(message) => (
              <View class="gap-3">
                <ErrorText message={message()} />
                <View class="flex-row">
                  <SecondaryButton title="Try again" onPress={load} />
                </View>
              </View>
            )}
          </If>
          <If when={!error() && shards() === null}>
            <Text class="text-muted-foreground">Loading instances…</Text>
          </If>
          <If when={shards()?.length === 0}>
            <Text class="text-muted-foreground">No instances on this server yet.</Text>
          </If>
          <If when={shards() !== null}>
            <View class={`md:w-72 ${shards()?.length === 1 ? "md:self-center" : "md:self-start"}`}>
              <PrimaryButton title="New instance" icon="plus" onPress={() => nav.push({ name: "createShard", serverId: props.serverId })} />
            </View>
          </If>
          <View class={`gap-4 md:flex-row md:flex-wrap ${shards()?.length === 1 ? "md:justify-center" : ""}`}>
          <Each of={shards()} key={(s: DeployedShard) => s.id}>
            {(shard) => (
              <View class="md:w-[48.5%] xl:w-[32.2%]">
              <ShardCard
                serverId={props.serverId}
                serverUrl={server?.serverUrl ?? ""}
                shard={shard()}
                state={states()[shard().id]}
                address={addresses()[shard().id]}
                busy={working() === shard().id}
                onAction={(action) => power(shard(), action)}
              />
              </View>
            )}
          </Each>
          </View>

          <If when={deleted().length > 0}>
            <View class="overflow-hidden rounded-(--radius) border border-white/10 bg-card/70">
              <View
                role="button"
                testID="recently-deleted"
                onPress={toggleDeleted}
                class="flex-row items-center gap-3 px-4 py-3 active:bg-accent"
              >
                <Text class="flex-1 text-sm font-semibold text-muted-foreground">Recently deleted</Text>
                <Text class="text-xs text-muted-foreground">{String(deleted().length)}</Text>
                <Icon name={showDeleted() ? "chevron-down" : "chevron-right"} size={16} tone="muted" />
              </View>
              <If when={showDeleted()}>
                <View class="gap-3 border-t border-white/10 p-4">
                  <Each of={deleted()} key={(d: DeployedShard) => d.id}>
                    {(d) => (
                      <View>
                        <DeletedRow
                          shard={d()}
                          busy={working() === d().id ? "Working…" : purging()[d().id] ? "Deleting forever…" : null}
                          error={deletedErrors()[d().id]}
                          filesGone={!!filesGone()[d().id]}
                          onRestore={() => restore(d())}
                          onPurge={() => purge(d())}
                        />

                      </View>
                    )}
                  </Each>
                </View>
              </If>
            </View>
          </If>
        </View>
      </Screen>
    </AppPage>
  );
}

/** One instance: its game's artwork with the state on it, then its name, CPU and RAM. */
function ShardCard(props: {
  serverId: string;
  serverUrl: string;
  shard: DeployedShard;
  state?: ShardState;
  address?: string;
  busy: boolean;
  onAction: (action: ShardPowerAction) => void;
}) {
  const menuOpen = signal(false);
  const copied = signal(false);
  const copy = async () => {
    if (!props.address) return;
    try {
      await Clipboard.writeText(props.address);
      copied.set(true);
      setTimeout(() => copied.set(false), 1500);
    } catch {
      // no clipboard here
    }
  };
  const title = () => props.shard.displayName || props.shard.name || props.shard.id;
  const art = () => artworkUrl(props.shard.displayImageSource, props.serverUrl, "banner");
  /** The art didn't load (missing on the panel): the placeholder shows instead of a blank. */
  const artFailed = signal(false);
  const tone = () => stateTone(props.state);
  const metrics = () => (tone() === "running" ? props.state?.metrics : null);
  const cpu = () => Number(metrics()?.cpuUsagePercent ?? 0);
  const memory = () => Number(metrics()?.memoryUsageMB ?? 0);
  const memoryLimit = () => Number(metrics()?.memoryLimitMB ?? 0);
  const go = (name: "console" | "files" | "shardSettings") => {
    const base = { serverId: props.serverId, id: props.shard.id, title: title() };
    if (name === "files") nav.push({ name, ...base, path: "" });
    else if (name === "console") nav.push({ name, ...base, tenantId: props.shard.tenantId });
    else nav.push({ name, ...base });
  };

  return (
    <View
      role="button"
      testID={`shard-${title()}`}
      onPress={() =>
        nav.push({ name: "shard", serverId: props.serverId, id: props.shard.id, title: title(), image: props.shard.displayImageSource })
      }
      onLongPress={() => menuOpen.set(true)}
      class="overflow-hidden rounded-(--radius) border border-white/10 bg-card/85 shadow-lg active:opacity-85"
    >
      <View class="aspect-[460/215] w-full bg-secondary">
        <If
          when={artFailed() ? null : art()}
          else={
            <View class="flex-1 items-center justify-center">
              <Icon name="gamepad" size={44} tone="muted" />
            </View>
          }
        >
          {(src) => (
            <Image
              src={src()}
              onError={() => artFailed.set(true)}
              accessibilityLabel={props.shard.templateSlug ?? ""}
              class="absolute inset-0 h-full w-full object-cover"
            />
          )}
        </If>
        <View class="absolute bottom-3 left-3">
          <If when={props.state} else={<StatusBadge label="Loading" status="offline" />}>
            {(s) => <StatusBadge label={stateLabel(s())} status={toneStatus(tone())} />}
          </If>
        </View>
        <View class="absolute top-3 right-3 flex-row items-center gap-2">
          <If when={props.shard.suspended}>
            <Pill label="Suspended" tone="warning" />
          </If>
          <Dropdown
            open={menuOpen()}
            onOpenChange={(o) => menuOpen.set(o)}
            title={title()}
            items={[
              ...powerItems({ title: title(), state: props.state ?? null, busy: props.busy, run: props.onAction }),
              { id: "console", label: "Console", icon: "terminal", onSelect: () => go("console") },
              { id: "files", label: "Files", icon: "folder", onSelect: () => go("files") },
              { id: "settings", label: "Settings", icon: "gear", onSelect: () => go("shardSettings") },
            ]}
            trigger={<MoreButton testID={`more-${title()}`} />}
          />
        </View>
      </View>

      <View class="gap-2.5 p-4">
        <View class="gap-1">
          <If when={props.address}>
            {(a) => (
              <View
                role="button"
                testID={`address-${title()}`}
                accessibilityLabel={`Address ${priv(a())}. Tap to copy.`}
                onPress={copy}
                class="flex-row items-center gap-1.5 self-start rounded-full bg-white/5 px-2.5 py-0.5 active:bg-white/15"
              >
                <Icon name="globe" size={12} color="#7dd3fc" />
                <Private class="font-mono text-xs font-semibold text-sky-300" text={a()} />
                <If when={copied()} else={<Icon name="copy" size={12} tone="muted" />}><Text class="text-[11px] text-muted-foreground">Copied</Text></If>
              </View>
            )}
          </If>
          <Text class="text-lg font-semibold text-card-foreground">{title()}</Text>
        </View>
        <If when={metrics()}>
          <View class="gap-2">
            <MeterRow label="CPU" value={`${cpu().toFixed(cpu() < 10 ? 1 : 0)}%`} fraction={cpu() / 100} barClass="bg-sky-400" />
            <MeterRow
              label="RAM"
              value={formatMb(memory())}
              fraction={memoryLimit() > 0 ? memory() / memoryLimit() : 0}
              barClass="bg-violet-400"
            />
          </View>
        </If>
      </View>
    </View>
  );
}

function MeterRow(props: { label: string; value: string; fraction: number; barClass: string }) {
  const percent = (): `${number}%` => `${Math.max(2, Math.min(100, props.fraction * 100))}%`;
  return (
    <View class="flex-row items-center gap-3">
      <Text class="w-9 text-xs font-semibold text-muted-foreground">{props.label}</Text>
      <View class="h-1.5 flex-1 overflow-hidden rounded-full bg-white/10">
        <View class={`h-full rounded-full ${props.barClass}`} style={{ width: percent() }} />
      </View>
      <Text class="w-20 text-right text-xs text-card-foreground tabular-nums">{props.value}</Text>
    </View>
  );
}

/** A deleted instance: its name and when, with Restore / Delete forever in its dropdown. */
function DeletedRow(props: { shard: DeployedShard; busy: string | null; error?: string; filesGone: boolean; onRestore: () => void; onPurge: () => void }) {
  const open = signal(false);
  const name = () => props.shard.displayName || props.shard.name || props.shard.id;
  return (
    <View class="flex-row items-center gap-3 py-1.5" onLongPress={() => open.set(!props.busy)}>
      <Icon name="trash" size={20} tone="muted" />
      <View class="flex-1">
        <Text class="text-base font-semibold text-card-foreground">{name()}</Text>
        <Text class="text-xs text-muted-foreground">
          {props.busy ? props.busy : props.shard.deletedAt ? `Deleted ${dateOf(new Date(props.shard.deletedAt))}` : "Deleted"}
        </Text>
        <If when={props.filesGone && !props.busy}>
          <Text class="text-xs text-warning">Its files are gone; only AMP's record is left.</Text>
        </If>
        <If when={props.busy ? null : props.error}>{(m) => <Text class="text-xs text-destructive">{m()}</Text>}</If>
      </View>
      <Dropdown
        open={open()}
        onOpenChange={(o) => open.set(o && !props.busy)}
        title={name()}
        items={[
          { id: "restore", label: "Restore", icon: "undo", hint: "Back into your instances", onSelect: props.onRestore },
          { id: "purge", label: "Delete forever", icon: "flame", tone: "danger", hint: "Removes its files too", onSelect: props.onPurge },
        ]}
        trigger={<MoreButton testID={`more-deleted-${name()}`} class="bg-transparent" />}
      />
    </View>
  );
}
