// What a CLI token may do (see "Token scopes" in docs/API.md): full access, or chosen projects with
// an access level each plus a level for every other project. Used when approving a CLI login and
// when creating an API key; the scope is fixed once the token exists.
import { useState } from "react";
import { Badge, Button, Combobox, Radio, Select } from "@cloudflare/kumo";
import { FolderSimpleIcon, XIcon } from "@phosphor-icons/react";
import { api, type Access, type Project, type ProjectRole, type TokenScope, type TokenScopeInput } from "@/api";
import { useI18n, type TKey } from "@/i18n";
import { useAsync } from "@/lib/hooks";
import { RoleBadge } from "@/pages/Projects";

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

/** A project as the picker and the chosen rows show it: owner/name, and in the picker the user's role. */
function ProjectName({ project, role }: { project: Project; role?: boolean }) {
  return (
    <span className="flex min-w-0 grow basis-32 items-center gap-2">
      <FolderSimpleIcon size={16} weight="duotone" className="shrink-0 text-kumo-subtle" />
      <span className="min-w-0 truncate" title={projectLabel(project)}>
        <span className="text-kumo-subtle">{project.owner.username}/</span>
        {project.name}
      </span>
      {role && (
        <span className="shrink-0">
          <RoleBadge role={project.role} />
        </span>
      )}
    </span>
  );
}

export function ScopeEditor({ value, onChange }: { value: ScopeDraft; onChange: (v: ScopeDraft) => void }) {
  const { t } = useI18n();
  const projects = useAsync(() => api.projects.list().then((r) => r.projects), []);
  const [query, setQuery] = useState("");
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
              // On a narrow screen the access menu wraps below the name instead of squeezing it.
              <div key={g.project_id} className="flex flex-wrap items-center gap-2 text-sm">
                {p ? <ProjectName project={p} /> : <span className="min-w-0 grow basis-32 truncate">{g.project_id}</span>}
                <div className="ml-auto flex items-center gap-2">
                  <Select
                    aria-label={t("scope.accessFor", { name: p ? projectLabel(p) : g.project_id })}
                    className="w-36"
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
              </div>
            );
          })}
          {available.length > 0 && (
            <Combobox
              items={available}
              value={null}
              inputValue={query}
              onInputValueChange={setQuery}
              onValueChange={(p: Project | null) => {
                if (!p) return;
                set({ projects: [...value.projects, { project_id: p.id, access: "read" }] });
                setQuery("");
              }}
              itemToStringLabel={(p: Project) => projectLabel(p)}
              autoHighlight
            >
              <Combobox.TriggerInput
                placeholder={t("scope.addProject")}
                aria-label={t("scope.addProject")}
                showOptionsLabel={t("scope.showProjects")}
                // Enter picks the highlighted project (the combobox handles that); with none
                // highlighted it would submit the surrounding form (the API key dialog).
                onKeyDown={(e) => e.key === "Enter" && !e.nativeEvent.isComposing && e.preventDefault()}
              />
              <Combobox.Content>
                <Combobox.Empty>{t("scope.noMatch")}</Combobox.Empty>
                <Combobox.List>
                  {(p: Project) => (
                    <Combobox.Item key={p.id} value={p} className="grid-cols-[minmax(0,1fr)_16px]">
                      <ProjectName project={p} role />
                    </Combobox.Item>
                  )}
                </Combobox.List>
              </Combobox.Content>
            </Combobox>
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
