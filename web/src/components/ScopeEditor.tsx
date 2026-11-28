// What a CLI token may do (see "Token scopes" in docs/API.md): full access, or chosen projects with
// an access level each plus a level for every other project. Used when approving a CLI login and
// when creating an API key; the scope is fixed once the token exists.
import { Badge, Button, Radio, Select } from "@cloudflare/kumo";
import { XIcon } from "@phosphor-icons/react";
import { api, type Access, type Project, type ProjectRole, type TokenScope, type TokenScopeInput } from "@/api";
import { useI18n, type TKey } from "@/i18n";
import { useAsync } from "@/lib/hooks";

export type ScopeDraft = { limited: boolean } & TokenScopeInput;

export const FULL_ACCESS: ScopeDraft = { limited: false, projects: [], others: "none" };

/** What to send: null = full access. */
export const scopeInput = (d: ScopeDraft): TokenScopeInput | null => (d.limited ? { projects: d.projects, others: d.others } : null);

/** A limited scope must grant something. */
export const scopeValid = (d: ScopeDraft) => !d.limited || d.others !== "none" || d.projects.length > 0;

const ACCESS: Access[] = ["read", "write", "manage"];
/** The levels a role can hand out: never more than the user may do. */
const UP_TO: Record<ProjectRole, Access[]> = { viewer: ["read"], editor: ["read", "write"], owner: ACCESS };

const projectLabel = (p: Pick<Project, "name" | "owner">) => `${p.owner.username}/${p.name}`;

export function ScopeEditor({ value, onChange }: { value: ScopeDraft; onChange: (v: ScopeDraft) => void }) {
  const { t } = useI18n();
  const projects = useAsync(() => api.projects.list().then((r) => r.projects), []);
  const byId = new Map((projects.data ?? []).map((p) => [p.id, p]));
  const chosen = new Set(value.projects.map((g) => g.project_id));
  const available = (projects.data ?? []).filter((p) => !chosen.has(p.id));
  const accessItems = (levels: readonly ("none" | Access)[]) => Object.fromEntries(levels.map((a) => [a, t(`scope.access.${a}` as TKey)]));
  const set = (patch: Partial<ScopeDraft>) => onChange({ ...value, ...patch });

  return (
    <div className="flex flex-col gap-4">
      <Radio.Group
        legend={t("scope.title")}
        appearance="card"
        value={value.limited ? "limited" : "full"}
        onValueChange={(v) => set({ limited: v === "limited" })}
      >
        <Radio.Item value="full" label={t("scope.full")} description={t("scope.fullDesc")} />
        <Radio.Item value="limited" label={t("scope.limited")} description={t("scope.limitedDesc")} />
      </Radio.Group>
      {value.limited && (
        <div className="flex flex-col gap-3 rounded-lg border border-kumo-line p-3">
          <span className="text-sm font-medium">{t("scope.projects")}</span>
          {value.projects.map((g, i) => {
            const p = byId.get(g.project_id);
            const levels = p ? UP_TO[p.role] : ACCESS;
            return (
              <div key={g.project_id} className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate text-sm">{p ? projectLabel(p) : g.project_id}</span>
                <Select
                  aria-label={t("scope.accessFor", { name: p ? projectLabel(p) : g.project_id })}
                  className="w-40"
                  value={g.access}
                  onValueChange={(v) => set({ projects: value.projects.map((x, j) => (j === i ? { ...x, access: v as Access } : x)) })}
                  items={accessItems(levels)}
                />
                <Button
                  variant="ghost"
                  shape="square"
                  size="sm"
                  icon={XIcon}
                  aria-label={t("scope.remove")}
                  onClick={() => set({ projects: value.projects.filter((_, j) => j !== i) })}
                />
              </div>
            );
          })}
          {available.length > 0 && (
            <Select
              aria-label={t("scope.addProject")}
              placeholder={t("scope.addProject")}
              className="w-full"
              loading={projects.loading}
              value={null}
              onValueChange={(id) => id && set({ projects: [...value.projects, { project_id: id as string, access: "read" }] })}
              items={Object.fromEntries(available.map((p) => [p.id, projectLabel(p)]))}
            />
          )}
          <Select
            label={t("scope.others")}
            hideLabel={false}
            description={t("scope.othersHint")}
            className="w-full"
            value={value.others}
            onValueChange={(v) => set({ others: v as ScopeDraft["others"] })}
            items={accessItems(["none", ...ACCESS])}
          />
          <p className="m-0 text-xs text-kumo-subtle">{t("scope.levelsHint")}</p>
        </div>
      )}
    </div>
  );
}

/** One line on what a token may do, with the details as a native tooltip. */
export function ScopeSummary({ scope }: { scope: TokenScope | null }) {
  const { t } = useI18n();
  if (!scope) return <Badge variant="neutral">{t("scope.full")}</Badge>;
  const lines = scope.projects.map(
    (g) => `${g.project_name ? `${g.owner_username}/${g.project_name}` : t("scope.gone")}: ${t(`scope.access.${g.access}` as TKey)}`,
  );
  lines.push(`${t("scope.others")}: ${t(`scope.access.${scope.others}` as TKey)}`);
  const parts = scope.projects.length ? [t("scope.nProjects", { n: scope.projects.length })] : [];
  if (scope.others !== "none") parts.push(t("scope.othersShort", { access: t(`scope.access.${scope.others}` as TKey) }));
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5" title={lines.join("\n")}>
      <Badge variant="orange">{t("scope.limited")}</Badge>
      <span className="truncate text-xs text-kumo-subtle">{parts.join(" · ")}</span>
    </span>
  );
}
