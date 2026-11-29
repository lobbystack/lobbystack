"use client";

import { InfoIcon } from "lucide-react";
import { useId } from "react";
import { useTranslation } from "react-i18next";

import type { ApiKeyScope } from "@lobbystack/shared";

import { Button } from "@/components/ui/button";
import { Field, FieldError, FieldLabel } from "@/components/ui/field";
import { Item, ItemActions, ItemContent, ItemGroup, ItemTitle } from "@/components/ui/item";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { allScopes, levelOf, offeredResources, withLevel, type PermissionLevel } from "@/lib/api-key-permissions";

export type PermissionMode = "all" | "restricted";

type ApiKeyPermissionPickerProps = {
  /** The translations the page reads its apiKeys.* copy from. */
  namespace: "settings" | "partner";
  offered: readonly ApiKeyScope[];
  scopes: readonly ApiKeyScope[];
  mode: PermissionMode;
  error: string | null;
  onChange: (scopes: ApiKeyScope[]) => void;
  onModeChange: (mode: PermissionMode) => void;
};

/**
 * The permissions of an API key: All, which grants every offered scope, or
 * Restricted, with one row per resource and a level for each. The rows build
 * the same list of scopes the API takes.
 */
export function ApiKeyPermissionPicker({ namespace, offered, scopes, mode, error, onChange, onModeChange }: ApiKeyPermissionPickerProps) {
  const { t } = useTranslation(namespace);
  const modeId = useId();
  const resources = offeredResources(offered);
  const groups = (["business", "partner"] as const).map((group) => ({ group, rows: resources.filter((resource) => resource.group === group) })).filter(({ rows }) => rows.length > 0);
  const modeItems = (["all", "restricted"] as const).map((value) => ({ value, label: t(`apiKeys.permissions.modes.${value}`) }));

  function chooseMode(next: PermissionMode) {
    onModeChange(next);
    if (next === "all") onChange(allScopes(scopes, offered));
  }

  return (
    <div className="flex flex-col gap-4">
      <Field data-invalid={error ? true : undefined} orientation="horizontal">
        <FieldLabel htmlFor={modeId}>{t("apiKeys.create.scopesLabel")}</FieldLabel>
        <Select items={modeItems} onValueChange={(value) => { if (value === "all" || value === "restricted") chooseMode(value); }} value={mode}>
          <SelectTrigger aria-describedby={error ? `${modeId}-error` : undefined} id={modeId} size="sm"><SelectValue /></SelectTrigger>
          <SelectContent><SelectGroup>{modeItems.map((item) => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}</SelectGroup></SelectContent>
        </Select>
      </Field>
      {mode === "restricted" ? groups.map(({ group, rows }) => (
        <section aria-label={groups.length > 1 ? undefined : t("apiKeys.create.scopesLabel")} aria-labelledby={groups.length > 1 ? `${modeId}-group-${group}` : undefined} className="flex flex-col gap-2" key={group}>
          {/* Its own id prefix: the business resource's row would otherwise share the business group's id. */}
          {groups.length > 1 ? <h3 className="type-meta" id={`${modeId}-group-${group}`}>{t(`apiKeys.permissions.groups.${group}`)}</h3> : null}
          <ItemGroup>
            {rows.map((resource) => {
              const name = t(`apiKeys.permissions.resources.${resource.id}.name`);
              const items = resource.levels.map((level) => ({ value: level, label: t(`apiKeys.permissions.levels.${level}`) }));
              return (
                <Item key={resource.id} role="listitem" size="xs" variant="outline">
                  <ItemContent>
                    <ItemTitle>
                      <span id={`${modeId}-${resource.id}`}>{name}</span>
                      <Tooltip>
                        <TooltipTrigger render={<Button aria-label={t("apiKeys.permissions.about", { name })} size="icon-xs" type="button" variant="ghost" />}>
                          <InfoIcon aria-hidden="true" />
                        </TooltipTrigger>
                        <TooltipContent>{t(`apiKeys.permissions.resources.${resource.id}.description`)}</TooltipContent>
                      </Tooltip>
                    </ItemTitle>
                  </ItemContent>
                  <ItemActions>
                    <Select items={items} onValueChange={(value) => { if (value) onChange(withLevel(scopes, resource, value as PermissionLevel)); }} value={levelOf(resource, scopes)}>
                      <SelectTrigger aria-labelledby={`${modeId}-${resource.id}`} size="sm"><SelectValue /></SelectTrigger>
                      <SelectContent><SelectGroup>{items.map((item) => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}</SelectGroup></SelectContent>
                    </Select>
                  </ItemActions>
                </Item>
              );
            })}
          </ItemGroup>
        </section>
      )) : null}
      {error ? <FieldError id={`${modeId}-error`}>{error}</FieldError> : null}
    </div>
  );
}
