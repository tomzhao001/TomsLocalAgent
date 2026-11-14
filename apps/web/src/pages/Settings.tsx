import { Loader2, X } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { ModelDialog } from "@/components/ModelDialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  canonicalStoredModel,
  defaultModelParams,
  formatVariantId,
  modelSummary,
  parseVariantId,
  type ModelInfo,
  type ModelParam,
} from "./model-choice";

const roleSettings = [
  { modelKey: "chatModel", rulesKey: "chatRules", label: "聊天默认模型" },
  { modelKey: "splitModel", rulesKey: "splitRules", label: "拆卡默认模型" },
  { modelKey: "planModel", rulesKey: "planRules", label: "Plan 默认模型" },
  { modelKey: "developModel", rulesKey: "developRules", label: "工作流开发默认模型" },
  { modelKey: "reviewModel", rulesKey: "reviewRules", label: "工作流审核默认模型", hint: "留空时沿用环境变量里的 REVIEW_MODEL。" },
  { modelKey: "qaModel", rulesKey: "qaRules", label: "QA 默认模型" },
  { modelKey: "devopsModel", rulesKey: "devopsRules", label: "DevOps 默认模型" },
] as const;

type RoleSetting = (typeof roleSettings)[number];
type ModelKey = RoleSetting["modelKey"];
type RulesKey = RoleSetting["rulesKey"];

type Workspace = {
  id: string;
  name: string;
  path: string;
  repos: string[];
  archived: boolean;
  cursorSettingSources?: CursorLayer[];
} & Partial<Record<ModelKey | RulesKey, string>>;

const cursorLayers = [
  { id: "project", label: "这个仓库的 .cursor/（含 mcp.json）" },
  { id: "user", label: "本机 ~/.cursor/ 里的用户级 skills 和配置" },
  { id: "plugins", label: "本机已安装的 Cursor plugins" },
] as const;

type CursorLayer = (typeof cursorLayers)[number]["id"];

export function SettingsPage({ onChanged }: { onChanged?: () => void }) {
  const [items, setItems] = useState<Workspace[]>([]);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [modelsLoading, setModelsLoading] = useState(true);
  const [name, setName] = useState("");
  const [path, setPath] = useState("");
  const [error, setError] = useState("");
  const [browsing, setBrowsing] = useState(false);
  const [roots, setRoots] = useState<string[]>([]);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  async function load() {
    const res = await fetch("/api/workspaces", { credentials: "include" });
    if (!res.ok) return;
    setItems((await res.json()) as Workspace[]);
  }

  async function reload() {
    await load();
    onChanged?.();
  }

  useEffect(() => {
    let cancelled = false;
    void load();
    void fetch("/api/workspaces/roots", { credentials: "include" })
      .then(async (res) => {
        const body = (await res.json().catch(() => ({}))) as { roots?: unknown };
        if (!cancelled && res.ok && Array.isArray(body.roots)) setRoots(body.roots.filter((item) => typeof item === "string"));
      })
      .catch(() => {});
    setModelsLoading(true);
    void fetch("/api/providers/cursor/models", { credentials: "include" })
      .then(async (res) => {
        const body = (await res.json().catch(() => [])) as ModelInfo[];
        if (!cancelled && res.ok && Array.isArray(body)) setModels(body);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setModelsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!menuOpen) return;
    function onPointerDown(event: MouseEvent) {
      if (!menuRef.current?.contains(event.target as Node)) setMenuOpen(false);
    }
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [menuOpen]);

  async function browse(root?: string) {
    setMenuOpen(false);
    setError("");
    setBrowsing(true);
    try {
      const res = await fetch("/api/workspaces/browse", {
        method: "POST",
        credentials: "include",
        headers: root ? { "content-type": "application/json" } : undefined,
        body: root ? JSON.stringify({ root }) : undefined,
      });
      const body = (await res.json().catch(() => ({}))) as { path?: string | null; message?: string };
      if (!res.ok) {
        setError(body.message ?? "无法打开目录选择");
        return;
      }
      if (body.path) setPath(body.path);
    } finally {
      setBrowsing(false);
    }
  }

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    const data = new FormData(event.currentTarget);
    const res = await fetch("/api/workspaces", {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: String(data.get("name") ?? ""), path: String(data.get("path") ?? "") }),
    });
    const body = (await res.json().catch(() => ({}))) as { message?: string };
    if (!res.ok) {
      setError(body.message ?? "保存失败");
      return;
    }
    setName("");
    setPath("");
    await reload();
  }

  async function rename(item: Workspace) {
    const next = window.prompt("新名称", item.name);
    if (!next) return;
    const res = await fetch(`/api/workspaces/${item.id}`, {
      method: "PATCH",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: next }),
    });
    if (!res.ok) {
      const body = (await res.json()) as { message?: string };
      setError(body.message ?? "修改失败");
      return;
    }
    await reload();
  }

  async function remove(item: Workspace) {
    setError("");
    const res = await fetch(`/api/workspaces/${item.id}`, { method: "DELETE", credentials: "include" });
    if (res.status === 409) {
      const body = (await res.json()) as { message?: string };
      setError(body.message ?? "只能归档");
      return;
    }
    await reload();
  }

  async function archive(item: Workspace) {
    setError("");
    const res = await fetch(`/api/workspaces/${item.id}/archive`, { method: "POST", credentials: "include" });
    const body = (await res.json().catch(() => ({}))) as { message?: string };
    if (!res.ok) {
      setError(body.message ?? "归档失败");
      return;
    }
    await reload();
  }

  async function scan(item: Workspace) {
    await fetch(`/api/workspaces/${item.id}/scan`, { method: "POST", credentials: "include" });
    await reload();
  }

  return (
    <section className="flex flex-col gap-4">
      <Card>
        <CardHeader>
          <CardTitle>Workspace</CardTitle>
        </CardHeader>
        <CardContent>
          <form className="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end" onSubmit={(event) => void create(event)}>
            <div className="grid gap-2">
              <Label htmlFor="workspace-name">名称</Label>
              <Input id="workspace-name" name="name" value={name} onChange={(e) => setName(e.target.value)} required />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="workspace-path">路径</Label>
              <div className="flex gap-2">
                <Input
                  id="workspace-path"
                  name="path"
                  className="min-w-0 flex-1"
                  value={path}
                  onChange={(e) => setPath(e.target.value)}
                  placeholder="本机任意已有目录"
                  required
                />
                <div className="relative" ref={menuRef}>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={browsing}
                    aria-expanded={roots.length > 1 ? menuOpen : undefined}
                    aria-haspopup={roots.length > 1 ? "menu" : undefined}
                    onClick={() => {
                      if (roots.length > 1) {
                        setMenuOpen((open) => !open);
                        return;
                      }
                      void browse();
                    }}
                  >
                    {browsing ? "选择中" : "浏览"}
                  </Button>
                  {menuOpen ? (
                    <div
                      role="menu"
                      className="absolute right-0 z-20 mt-1 min-w-48 max-w-[min(24rem,calc(100vw-2rem))] rounded-lg border bg-background p-1 shadow-md"
                    >
                      {roots.map((root) => (
                        <button
                          key={root}
                          type="button"
                          role="menuitem"
                          className="block w-full break-all rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted"
                          onClick={() => void browse(root)}
                        >
                          {root}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
              </div>
            </div>
            <Button type="submit">添加</Button>
          </form>
        </CardContent>
      </Card>
      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      <div className="grid gap-3">
        {items.map((item) => (
          <Card key={item.id} size="sm">
            <CardHeader>
              <CardTitle>
                {item.name}
                {item.archived ? "（已归档）" : ""}
              </CardTitle>
              <CardDescription className="break-all">{item.path}</CardDescription>
            </CardHeader>
            <WorkspaceSettings
              item={item}
              models={models}
              modelsLoading={modelsLoading}
              onError={setError}
              onSaved={() => void reload()}
              onRename={() => void rename(item)}
              onScan={() => void scan(item)}
              onArchive={() => void archive(item)}
              onRemove={() => void remove(item)}
            />
          </Card>
        ))}
      </div>
    </section>
  );
}

function modelState(item: Workspace, models: ModelInfo[]): Record<ModelKey, string> {
  return {
    chatModel: canonicalStoredModel(models, item.chatModel ?? ""),
    splitModel: canonicalStoredModel(models, item.splitModel ?? ""),
    planModel: canonicalStoredModel(models, item.planModel ?? ""),
    developModel: canonicalStoredModel(models, item.developModel ?? ""),
    reviewModel: canonicalStoredModel(models, item.reviewModel ?? ""),
    qaModel: canonicalStoredModel(models, item.qaModel ?? ""),
    devopsModel: canonicalStoredModel(models, item.devopsModel ?? ""),
  };
}

function rulesState(item: Workspace): Record<RulesKey, string> {
  return {
    chatRules: item.chatRules ?? "",
    splitRules: item.splitRules ?? "",
    planRules: item.planRules ?? "",
    developRules: item.developRules ?? "",
    reviewRules: item.reviewRules ?? "",
    qaRules: item.qaRules ?? "",
    devopsRules: item.devopsRules ?? "",
  };
}

function WorkspaceSettings({
  item,
  models,
  modelsLoading,
  onError,
  onSaved,
  onRename,
  onScan,
  onArchive,
  onRemove,
}: {
  item: Workspace;
  models: ModelInfo[];
  modelsLoading: boolean;
  onError: (message: string) => void;
  onSaved: () => void;
  onRename: () => void;
  onScan: () => void;
  onArchive: () => void;
  onRemove: () => void;
}) {
  const [roleModels, setRoleModels] = useState<Record<ModelKey, string>>(() => modelState(item, models));
  const [roleRules, setRoleRules] = useState<Record<RulesKey, string>>(() => rulesState(item));
  const [sources, setSources] = useState<CursorLayer[]>(item.cursorSettingSources ?? []);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setRoleModels(modelState(item, models));
    setRoleRules(rulesState(item));
    setSources(item.cursorSettingSources ?? []);
  }, [item, models]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    onError("");
    const res = await fetch(`/api/workspaces/${item.id}`, {
      method: "PATCH",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...roleModels, ...roleRules, cursorSettingSources: sources }),
    });
    setSaving(false);
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { message?: string };
      onError(body.message ?? "保存失败");
      return;
    }
    onSaved();
  }

  return (
    <form className="contents" onSubmit={(event) => void save(event)}>
      <CardContent className="flex flex-col gap-4">
        <p className="text-muted-foreground">仓库：{item.repos.length === 0 ? "无" : item.repos.join("，")}</p>
        {roleSettings.map((role) => (
          <fieldset key={role.modelKey} className="grid gap-2">
            <ModelField
              label={role.label}
              value={roleModels[role.modelKey]}
              models={models}
              loading={modelsLoading}
              onChange={(value) => setRoleModels((current) => ({ ...current, [role.modelKey]: value }))}
            />
            <div className="grid gap-2">
              <Label htmlFor={`${item.id}-${role.rulesKey}`}>规则</Label>
              <Textarea
                id={`${item.id}-${role.rulesKey}`}
                aria-label={`${role.label}规则`}
                value={roleRules[role.rulesKey]}
                onChange={(event) => setRoleRules((current) => ({ ...current, [role.rulesKey]: event.target.value }))}
              />
            </div>
            {"hint" in role ? <p className="text-sm text-muted-foreground">{role.hint}</p> : null}
          </fieldset>
        ))}
        <fieldset className="grid gap-2">
          <legend className="text-sm font-medium">Cursor 配置层</legend>
          {cursorLayers.map((layer) => (
            <label key={layer.id} className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={sources.includes(layer.id)}
                onChange={(event) => {
                  setSources((current) =>
                    event.target.checked ? [...current, layer.id] : current.filter((item) => item !== layer.id),
                  );
                }}
              />
              <span>{layer.label}</span>
            </label>
          ))}
        </fieldset>
      </CardContent>
      <CardFooter className="gap-2">
        <Button type="submit" size="sm" variant="outline" disabled={saving}>
          {saving ? <Loader2 className="animate-spin" data-icon="inline-start" /> : null}
          保存
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={onRename}>
          改名
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={onScan}>
          重新扫描
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={onArchive}>
          归档
        </Button>
        <Button type="button" size="sm" variant="destructive" onClick={onRemove}>
          删除
        </Button>
      </CardFooter>
    </form>
  );
}

function ModelField({
  label,
  value,
  models,
  loading,
  onChange,
}: {
  label: string;
  value: string;
  models: ModelInfo[];
  loading: boolean;
  onChange: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [draftId, setDraftId] = useState("");
  const [draftParams, setDraftParams] = useState<ModelParam[]>([]);
  const parsed = parseVariantId(value);
  const selected = models.find((item) => item.id === parsed.id);
  const summary = value
    ? modelSummary(selected, parsed.params.length ? parsed.params : defaultModelParams(selected))
    : "沿用环境变量";

  function openDialog() {
    const model = selected ?? models[0];
    if (!model) return;
    setDraftId(model.id);
    setDraftParams(parsed.id === model.id && parsed.params.length ? parsed.params : defaultModelParams(model));
    setOpen(true);
  }

  return (
    <div className="grid gap-2">
      <Label>{label}</Label>
      <div className="flex gap-1">
        <Button
          type="button"
          variant="outline"
          className="min-w-0 flex-1 justify-start"
          aria-label={label}
          disabled={loading || models.length === 0}
          onClick={openDialog}
        >
          {loading ? (
            <>
              <Loader2 className="animate-spin" data-icon="inline-start" />
              加载模型…
            </>
          ) : (
            <span className="truncate">{!value || selected ? summary : parsed.id}</span>
          )}
        </Button>
        <Button type="button" size="icon" variant="ghost" aria-label={`清空${label}`} disabled={!value} onClick={() => onChange("")}>
          <X />
        </Button>
      </div>
      <ModelDialog
        open={open}
        models={models}
        draftId={draftId}
        draftParams={draftParams}
        title={label}
        onOpenChange={setOpen}
        onModel={(id) => {
          setDraftId(id);
          setDraftParams(defaultModelParams(models.find((item) => item.id === id)));
        }}
        onParams={setDraftParams}
        onApply={() => {
          onChange(formatVariantId(draftId, draftParams));
          setOpen(false);
        }}
      />
    </div>
  );
}
