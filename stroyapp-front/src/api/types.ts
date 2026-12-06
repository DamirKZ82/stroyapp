/**
 * Типы данных из бэка.
 * snake_case сохраняем, чтобы не было конверсии и не потерять что-то при рефакторинге.
 */

export interface User {
  id: number;
  guid: string;
  phone: string;
  full_name: string | null;
  language: 'ru' | 'kz';
  /**
   * Принял ли человек действующие Условия использования. false — вход ещё
   * не закончен: шторка входа покажет шаг согласия. Поля нет вовсе, если
   * сервер старше него, — тогда согласие не спрашиваем: принять его негде.
   */
  terms_accepted?: boolean;
  /**
   * Номер действующей версии условий. Возвращается серверу вместе с
   * согласием: так он знает, какой текст человек видел.
   */
  terms_version?: string;
}

export interface AuthVerifyResponse {
  token: string;
  is_new_user: boolean;
  user: User;
}

export interface City {
  id: number;
  name_ru: string;
  name_kz: string;
}

// ---------------------- Categories / Providers ----------------------

/**
 * Вид объявления: магазин стройматериалов или бригада / мастер.
 * Задаётся категорией.
 */
export type ListingKind = 'material' | 'service';

export interface Category {
  id: number;
  code: string;
  kind: ListingKind;
  name_ru: string;
  name_kz: string;
  icon: string | null;
  sort_order: number;
}

/** Краткая категория внутри карточки и деталей объявления. */
export interface CategoryBrief {
  id: number;
  code: string;
  kind?: ListingKind;
  name_ru: string;
  name_kz: string;
}

/** Признак объявления: доставка, рассрочка, договор, гарантия… */
export interface ProviderAttr {
  id: number;
  code: string;
  name_ru: string;
  name_kz: string;
  icon: string | null;
}

export interface ProviderAttrType extends ProviderAttr {
  sort_order?: number;
  category_code?: string;
}

/** Единица измерения прайса (коды — libs/units.py на бэке). */
export type PriceUnit =
  | 'piece' | 'm2' | 'm3' | 'm' | 'kg' | 'ton' | 'bag' | 'pack'
  | 'roll' | 'sheet' | 'liter' | 'hour' | 'day' | 'trip' | 'object' | 'work';

export interface Unit {
  code: PriceUnit;
  name_ru: string;
  name_kz: string;
}

/** Позиция прайса: товар магазина или работа бригады. price null — договорная. */
export interface PriceItem {
  guid?: string;
  name: string;
  unit: PriceUnit;
  price: number | null;
  /** Каталог: описание и фото позиции. */
  description?: string | null;
  photo_path?: string | null;
  thumb_path?: string | null;
  /** «Опубликовать»: false — позиция хранится, но клиентам не видна. */
  is_published?: boolean;
  sort_order?: number;
  /** Товар или услуга; задаётся категорией. */
  kind?: ListingKind;
  category_id?: number | null;
  category?: { id: number; name_ru: string; name_kz: string } | null;
  /** Товар: в каких магазинах продавца он есть. У услуги пусто. */
  store_guids?: string[];
}

/** Магазин (точка продаж) продавца. */
export interface SellerStore {
  guid: string;
  city: City;
  name: string | null;
  address: string;
  latitude: number | null;
  longitude: number | null;
  phone: string | null;
  hours: string | null;
}

/** Соцсети объявления — готовые ссылки (сервер собирает их из ника или номера). */
export interface Socials {
  instagram: string | null;
  whatsapp: string | null;
  telegram: string | null;
  tiktok: string | null;
  youtube: string | null;
  website: string | null;
}

export type SocialKey = keyof Socials;

/** Работа в портфолио. */
export interface PortfolioWork {
  guid: string;
  title: string;
  description: string | null;
  sort_order: number;
  created_at: string;
  updated_at: string;
  photos: Photo[];
}

/** Позиция прайса, совпавшая с текстом поиска, — под карточкой в списке. */
export interface MatchedItem {
  guid: string;
  name: string;
  unit: PriceUnit;
  price: number | null;
}

export interface ProviderBrief {
  id: number;
  guid: string;
  name: string;
  description: string | null;
  address?: string | null;
  price_from: number | null;
  price_unit: PriceUnit | null;
  latitude?: number | null;
  longitude?: number | null;
  is_active?: boolean;
  /** «Проверенный»: админ сверил БИН/ИИН и у владельца оплачен Pro. */
  verified?: boolean;
  /** Поиск с городом: сколько магазинов продавца в этом городе. */
  stores_in_city?: number;
  /** Сколько позиций каталога подошло под поиск. */
  matched_count?: number;
}

export interface ProviderCardData {
  provider: ProviderBrief;
  /** Категория самой дешёвой подходящей позиции; null — без категории. */
  category: CategoryBrief | null;
  city: City;
  main_photo: string | null;
  main_thumb: string | null;
  rating: { avg: number; count: number };
  /** Позиции прайса, совпавшие с текстом поиска (пусто без текста). */
  matched_items?: MatchedItem[];
}

export interface ProviderSearchResponse {
  items: ProviderCardData[];
  total: number;
  page: number;
  page_size: number;
}

/** Магазин, где есть найденный товар (в выбранном городе). */
export interface ItemStore {
  guid: string;
  name: string | null;
  address: string;
  latitude: number | null;
  longitude: number | null;
  phone: string | null;
  hours: string | null;
  city_id: number;
}

/** Строка поиска по каталогам: позиция + продавец + где она есть. */
export interface ItemSearchRow {
  item: {
    guid: string;
    name: string;
    unit: PriceUnit;
    price: number | null;
    description?: string | null;
    photo_path?: string | null;
    thumb_path?: string | null;
    kind?: ListingKind;
  };
  provider: { guid: string; name: string; address: string | null; verified?: boolean };
  /** Товар: магазины с ним (в городе поиска, если он выбран). */
  stores?: ItemStore[];
  category: CategoryBrief | null;
  city: City;
  main_thumb: string | null;
  rating: { avg: number; count: number };
}

export interface ItemSearchResponse {
  items: ItemSearchRow[];
  total: number;
  page: number;
  page_size: number;
}

export interface PublicProviderDetails {
  id: number;
  guid: string;
  name: string;
  description: string | null;
  phone: string | null;
  address: string | null;
  latitude: number | null;
  longitude: number | null;
  price_from: number | null;
  price_unit: PriceUnit | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
  photos: Photo[];
  attrs: ProviderAttr[];
  items: PriceItem[];
  works: PortfolioWork[];
  socials: Socials;
  /** Магазины продавца (где есть его товары). */
  stores?: SellerStore[];
  /** Города, где продавец оказывает услуги. */
  service_cities?: City[];
  category: CategoryBrief | null;
  /** Домашний город продавца. */
  city: City;
  /** «Проверенный»: админ сверил БИН/ИИН и у владельца оплачен Pro. */
  verified?: boolean;
}

export interface ApiErrorBody {
  message?: string;
}

export interface Photo {
  id: number;
  file_path: string;
  thumb_path: string;
  sort_order: number;
}

// ---------------------- Bookings ----------------------

/**
 * awaiting_client — заявку оформил мастер, ждёт подтверждения клиента; продавец
 * её не видит. declined — клиент не подтвердил, withdrawn — мастер отозвал.
 */
export type BookingStatus =
  | 'awaiting_client'
  | 'pending'
  | 'confirmed'
  | 'rejected'
  | 'cancelled'
  | 'declined'
  | 'withdrawn';

export interface Booking {
  id: number;
  guid: string;
  /** Желаемая дата доставки или начала работ. */
  event_date: string;
  /** Адрес объекта. */
  address: string | null;
  comment: string | null;
  status: BookingStatus;
  rejected_reason: string | null;
  created_at: string;
  updated_at: string;
  provider: {
    id: number;
    guid: string | null;
    name: string | null;
    category_code: string | null;
    category_kind: ListingKind | null;
  } | null;
  provider_deleted: boolean;
  client?: { name: string | null; phone: string | null };
  /** Мастер, оформивший заявку от имени клиента; null — клиент сам. */
  ordered_by: { name: string | null; phone: string | null } | null;
}

// ---------------------- Masters ----------------------

export type MasterLinkStatus = 'invited' | 'active';

/** Связь «клиент — мастер». В masters имя — как подписал клиент, пока мастер не принял. */
export interface MasterLink {
  guid: string;
  status: MasterLinkStatus;
  name: string | null;
  phone: string | null;
  created_at: string;
  accepted_at: string | null;
}

export interface MastersOverview {
  /** Мои мастера (я — клиент). */
  masters: MasterLink[];
  /** Клиенты, для которых я заказываю (я — мастер). */
  clients: MasterLink[];
  /** Приглашения стать мастером, ждущие моего ответа. */
  invites: MasterLink[];
}

// ---------------------- Reviews ----------------------

export interface Review {
  id: number;
  guid: string;
  rating: number;
  text: string | null;
  owner_reply: string | null;
  owner_reply_at: string | null;
  created_at: string;
  client_name: string;
}

export interface ReviewsResponse {
  items: Review[];
  avg_rating: number;
  reviews_count: number;
  /** Сколько отзывов на каждую оценку: ключи '1'…'5'. */
  distribution?: Record<string, number>;
}

/** Отзыв о продавце — владельцу. */
export interface IncomingReview extends Omit<Review, 'id'> {
  provider: { guid: string; name: string };
}

export interface IncomingReviewsResponse {
  items: IncomingReview[];
  avg_rating: number;
  reviews_count: number;
  unanswered: number;
}

// ---------------------- Favorites ----------------------

export interface FavoriteItem extends ProviderCardData {
  type: 'provider';
  favorited_at: string;
}

// ---------------------- Subscription ----------------------

/**
 * Тариф продавца. none — объявлений ещё не было; trial — пробный период;
 * free — пробный кончился, Pro не оплачен; pro — оплачен.
 */
export type PlanTier = 'none' | 'trial' | 'free' | 'pro';

export interface SellerPlan {
  tier: PlanTier;
  trial_ends_at: string | null;
  paid_until: string | null;
  /** Сколько позиций прайса видно клиентам при этом тарифе. */
  items_limit: number;
  /** Выше в поиске при сортировке «по рейтингу». */
  promoted: boolean;
}

export interface PlanOffer {
  trial_days: number;
  free_items: number;
  pro_items: number;
  periods: { months: number; amount: number }[];
  /** false — оплата картой пока не подключена. */
  can_pay: boolean;
}

export interface PlanPayment {
  guid: string;
  months: number;
  amount: number;
  status: 'paid' | 'failed';
  gateway: string;
  created_at: string;
  paid_at: string | null;
}

export interface ProviderVerification {
  bin: string | null;
  requested_at: string | null;
  verified_at: string | null;
}
