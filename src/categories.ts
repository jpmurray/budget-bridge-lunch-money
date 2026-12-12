import type { Category, CategoryWrite, Id } from "./types.js";

type CategoryInfo = { category: Category; group?: Category };

function categoryIndex(categories: Category[]): Map<Id, CategoryInfo> {
  const result = new Map<Id, CategoryInfo>();
  const visit = (category: Category, group?: Category) => {
    result.set(category.id, { category, ...(group ? { group } : {}) });
    for (const child of category.children ?? []) visit(child, category.is_group ? category : group);
  };
  for (const category of categories) visit(category);
  for (const info of result.values())
    if (!info.category.is_group && !info.group && info.category.group_id != null) {
      const group = result.get(info.category.group_id)?.category;
      if (group?.is_group) result.set(info.category.id, { category: info.category, group });
    }
  return result;
}
function categoryPath(info: CategoryInfo): string {
  return info.group ? `${info.group.name} > ${info.category.name}` : info.category.name;
}
function categoryLocation(info: CategoryInfo): string {
  if (info.category.is_group) return "a category group";
  if (info.group) return `a category under group '${info.group.name}'`;
  return "a standalone category";
}
function groupedCategoryKey(groupName: string, categoryName: string): string {
  return JSON.stringify([groupName, categoryName]);
}
function categoryFlags(category: Category): CategoryWrite {
  const result: CategoryWrite = { name: category.name, is_group: category.is_group };
  for (const field of ["is_income", "exclude_from_budget", "exclude_from_totals"] as const)
    if (category[field] !== undefined) result[field] = category[field];
  return result;
}

type CategoryPlan = { sourceId: Id; path: string; categoryId: Id };
type CategoryCreate = { path: string; input: CategoryWrite; virtualId: Id };
export function preflightCategories(
  source: string,
  sourceCategories: Category[],
  familyCategories: Category[],
  usedIds: Set<Id>,
): { plans: CategoryPlan[]; creates: CategoryCreate[] } {
  const sourceIndex = categoryIndex(sourceCategories);
  const familyIndex = categoryIndex(familyCategories);
  const familyEntries = [...familyIndex.values()];
  const plans: CategoryPlan[] = [];
  const creates: CategoryCreate[] = [];
  const virtualByPath = new Map<string, Id>();
  let virtualId = -1;
  const fail = (path: string, expected: string, conflicts: CategoryInfo[]): never => {
    const locations = [...new Set(conflicts.map(categoryLocation))].join(" and ");
    throw new Error(
      `Source '${source}' category '${path}' expects ${expected}, but Family has the same name as ${locations}. Rename or move the Family category, then retry.`,
    );
  };
  const sameName = (name: string) => familyEntries.filter((info) => info.category.name === name);
  const exactGroup = (name: string) =>
    familyEntries.filter((info) => info.category.is_group && info.category.name === name);
  const exactStandalone = (name: string) =>
    familyEntries.find(
      (info) =>
        !info.category.is_group &&
        !info.group &&
        info.category.group_id == null &&
        info.category.name === name,
    );
  const groupTarget = (group: Category, path: string): Id => {
    const matches = exactGroup(group.name);
    const named = sameName(group.name);
    if (named.some((info) => !info.category.is_group) || matches.length > 1)
      fail(path, `a category group named '${group.name}'`, named);
    if (matches[0]) return matches[0].category.id;
    const existing = virtualByPath.get(group.name);
    if (existing !== undefined) return existing;
    const id = virtualId--;
    virtualByPath.set(group.name, id);
    creates.push({ path: group.name, input: categoryFlags(group), virtualId: id });
    return id;
  };
  for (const sourceId of usedIds) {
    const info = sourceIndex.get(sourceId);
    if (!info)
      throw new Error(`Source '${source}' category '${sourceId}' was not returned by Lunch Money`);
    const path = categoryPath(info);
    if (info.category.is_group) {
      plans.push({ sourceId, path, categoryId: groupTarget(info.category, path) });
      continue;
    }
    if (info.group) {
      const targetGroup = groupTarget(info.group, path);
      const matching = familyEntries.filter(
        (candidate) =>
          !candidate.category.is_group &&
          candidate.category.name === info.category.name &&
          candidate.group?.id === targetGroup,
      );
      if (
        sameName(info.category.name).some(
          (candidate) => candidate.category.is_group || candidate.group?.id !== targetGroup,
        )
      )
        fail(path, `a category under group '${info.group.name}'`, sameName(info.category.name));
      let target = matching[0]?.category.id;
      if (target === undefined) {
        const key = groupedCategoryKey(info.group.name, info.category.name);
        const existingVirtual = virtualByPath.get(key);
        if (existingVirtual !== undefined) target = existingVirtual;
        else {
          target = virtualId--;
          virtualByPath.set(key, target);
          creates.push({
            path,
            input: { ...categoryFlags(info.category), is_group: false, group_id: targetGroup },
            virtualId: target,
          });
        }
      }
      plans.push({ sourceId, path, categoryId: target });
    } else {
      const same = sameName(info.category.name);
      const target = exactStandalone(info.category.name);
      if (
        same.some(
          (candidate) =>
            candidate.category.is_group || candidate.group || candidate.category.group_id != null,
        ) ||
        same.length > 1
      )
        fail(path, "a standalone category", same);
      if (target) plans.push({ sourceId, path, categoryId: target.category.id });
      else {
        const existing = virtualByPath.get(info.category.name);
        const id = existing ?? virtualId--;
        if (existing === undefined) {
          virtualByPath.set(info.category.name, id);
          creates.push({
            path,
            input: { ...categoryFlags(info.category), is_group: false },
            virtualId: id,
          });
        }
        plans.push({ sourceId, path, categoryId: id });
      }
    }
  }
  return { plans, creates };
}
