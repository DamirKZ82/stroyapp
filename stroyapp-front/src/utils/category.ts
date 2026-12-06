import type { ListingKind, PriceUnit } from '@/api/types';

/**
 * Вид объявления по категории: магазин стройматериалов или услуга
 * (бригады и мастера, дизайнеры, аренда инструмента и техники).
 * Иконки и подписи вида — в одном месте, чтобы поиск, мои объявления и
 * форма говорили одинаково.
 */
export const KIND_KEY: Record<ListingKind, string> = {
  material: 'kind.material',
  service: 'kind.service',
};

export const KIND_ICON: Record<ListingKind, 'storefront-outline' | 'toolbox-outline'> = {
  material: 'storefront-outline',
  service: 'toolbox-outline',
};

export const KINDS: ListingKind[] = ['material', 'service'];

/**
 * Единица цены по умолчанию для новой строки прайса и «цены от». Аренду
 * считают посуточно, спецтехнику — рейсами, остальные работы — метрами.
 */
const CATEGORY_UNIT: Record<string, PriceUnit> = {
  tool_rental: 'day',
  scaffold_rental: 'day',
  machinery: 'trip',
};

const KIND_UNIT: Record<ListingKind, PriceUnit> = { material: 'piece', service: 'm2' };

export function defaultUnit(kind: ListingKind, categoryCode?: string | null): PriceUnit {
  return (categoryCode && CATEGORY_UNIT[categoryCode]) || KIND_UNIT[kind];
}
