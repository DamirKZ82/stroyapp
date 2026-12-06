import { apiClient } from './client';
import type {
  CategoryBrief, City, ListingKind, Photo, PortfolioWork, PriceItem, PriceUnit,
  ProviderAttr, ProviderVerification, PublicProviderDetails, SellerStore, Socials,
} from './types';

type UploadFile = { uri: string; name: string; type: string };

/** Время на загрузку пачки фото: две минуты вместо общих двадцати секунд. */
const UPLOAD_TIMEOUT_MS = 120000;

/** Профиль продавца: один на аккаунт. */
export interface ProviderBody {
  category_id?: number | null;
  /** Домашний город продавца. */
  city_id: number;
  name: string;
  description?: string | null;
  phone?: string | null;
  address?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  price_from?: number | null;
  price_unit?: PriceUnit | null;
  attr_ids?: number[];
  /** Ник, адрес или номер; пустая строка стирает. Поля, которых нет, не меняются. */
  socials?: Partial<Record<keyof Socials, string>>;
  /** Города, где продавец оказывает услуги; заменяют прежний список. */
  service_city_ids?: number[];
}

export type ProviderPatchBody = Partial<ProviderBody> & { is_active?: boolean };

export interface OwnerProviderFull {
  id: number;
  guid: string;
  category_id: number | null;
  city_id: number;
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
  stores: SellerStore[];
  service_cities: City[];
  /** БИН/ИИН и проверка админом — для значка «Проверенный». */
  verification?: ProviderVerification;
}

export interface MyProvider
  extends Omit<OwnerProviderFull,
    'photos' | 'attrs' | 'items' | 'works' | 'verification' | 'stores' | 'service_cities'> {
  category: CategoryBrief | null;
  main_thumb: string | null;
  /** Позиций в прайсе. */
  items_count: number;
  /** Из них опубликовано (видно клиентам). */
  published_count?: number;
  /** Админ сверил БИН/ИИН (значок клиентам виден, только пока оплачен Pro). */
  verified?: boolean;
}

export interface UploadedPhoto {
  id: number;
  file_path: string;
  thumb_path: string;
  sort_order: number;
}

export interface StoreBody {
  city_id?: number;
  name?: string | null;
  address?: string;
  latitude?: number | null;
  longitude?: number | null;
  phone?: string | null;
  hours?: string | null;
}

export interface CatalogItemBody {
  name?: string;
  unit?: PriceUnit;
  price?: number | null;
  description?: string | null;
  photo_path?: string | null;
  thumb_path?: string | null;
  is_published?: boolean;
  kind?: ListingKind;
  category_id?: number | null;
  /** Товар: магазины, где он есть. */
  store_guids?: string[];
}

/** Профиль продавца, его магазины и каталог + публичные детали для карточки. */
export const providersApi = {
  async my(): Promise<{ items: MyProvider[] }> {
    const { data } = await apiClient.get<{ items: MyProvider[] }>('/providers/my');
    return data;
  },

  async create(body: ProviderBody): Promise<{ provider: OwnerProviderFull }> {
    const { data } = await apiClient.post<{ provider: OwnerProviderFull }>('/providers', body);
    return data;
  },

  async get(guid: string): Promise<{ provider: OwnerProviderFull }> {
    const { data } = await apiClient.get<{ provider: OwnerProviderFull }>(`/providers/${guid}`);
    return data;
  },

  async patch(guid: string, body: ProviderPatchBody): Promise<{ provider: OwnerProviderFull }> {
    const { data } = await apiClient.patch<{ provider: OwnerProviderFull }>(
      `/providers/${guid}`, body,
    );
    return data;
  },

  async remove(guid: string): Promise<{ deleted: true }> {
    const { data } = await apiClient.delete<{ deleted: true }>(`/providers/${guid}`);
    return data;
  },

  async uploadPhotos(
    providerGuid: string,
    files: { uri: string; name: string; type: string }[],
  ): Promise<{ items: UploadedPhoto[] }> {
    const form = new FormData();
    for (const f of files) {
      // @ts-expect-error React Native FormData file shape
      form.append('files', { uri: f.uri, name: f.name, type: f.type });
    }
    const { data } = await apiClient.post<{ items: UploadedPhoto[] }>(
      `/providers/${providerGuid}/photos`,
      form,
      // Общий таймаут клиента — 20 с: пачка из двадцати снимков по мобильной
      // сети в него не укладывается, а сервер при этом успевал их сохранить.
      { headers: { 'Content-Type': 'multipart/form-data' }, timeout: UPLOAD_TIMEOUT_MS },
    );
    return data;
  },

  async deletePhoto(photoId: number): Promise<{ deleted: true }> {
    const { data } = await apiClient.delete<{ deleted: true }>(`/providers/photos/${photoId}`);
    return data;
  },

  async reorderPhotos(providerGuid: string, photoIds: number[]): Promise<{ items: Photo[] }> {
    const { data } = await apiClient.patch<{ items: Photo[] }>(
      `/providers/${providerGuid}/photos/order`,
      { photo_ids: photoIds },
    );
    return data;
  },

  /** Заменить прайс целиком: порядок в списке — порядок показа. */
  async saveItems(guid: string, items: PriceItem[]): Promise<{ items: PriceItem[] }> {
    const { data } = await apiClient.put<{ items: PriceItem[] }>(
      `/providers/${guid}/items`,
      {
        items: items.map(({
          guid, name, unit, price, description, photo_path, thumb_path, is_published,
          kind, category_id, store_guids,
        }) => ({
          guid, name, unit, price, kind, category_id, store_guids,
          is_published: is_published ?? true,
          description: description || null,
          photo_path: photo_path ?? null,
          thumb_path: thumb_path ?? null,
        })),
      },
    );
    return data;
  },

  /** Фото позиции каталога: пути кладут в позицию и сохраняют вместе с прайсом. */
  async uploadItemPhoto(
    providerGuid: string,
    file: UploadFile,
  ): Promise<{ photo_path: string; thumb_path: string }> {
    const form = new FormData();
    // @ts-expect-error React Native FormData file shape
    form.append('file', { uri: file.uri, name: file.name, type: file.type });
    const { data } = await apiClient.post<{ photo_path: string; thumb_path: string }>(
      `/providers/${providerGuid}/items/photo`,
      form,
      { headers: { 'Content-Type': 'multipart/form-data' }, timeout: UPLOAD_TIMEOUT_MS },
    );
    return data;
  },

  // ---- Магазины ----

  async createStore(providerGuid: string, body: StoreBody): Promise<{ guid: string; stores: SellerStore[] }> {
    const { data } = await apiClient.post<{ guid: string; stores: SellerStore[] }>(
      `/providers/${providerGuid}/stores`, body,
    );
    return data;
  },

  async patchStore(storeGuid: string, body: StoreBody): Promise<{ stores: SellerStore[] }> {
    const { data } = await apiClient.patch<{ stores: SellerStore[] }>(`/stores/${storeGuid}`, body);
    return data;
  },

  async deleteStore(storeGuid: string): Promise<{ stores: SellerStore[] }> {
    const { data } = await apiClient.delete<{ stores: SellerStore[] }>(`/stores/${storeGuid}`);
    return data;
  },

  // ---- Каталог по одной позиции ----

  async createItem(providerGuid: string, body: CatalogItemBody): Promise<{ item: PriceItem }> {
    const { data } = await apiClient.post<{ item: PriceItem }>(
      `/providers/${providerGuid}/catalog`, body,
    );
    return data;
  },

  async patchItem(itemGuid: string, body: CatalogItemBody): Promise<{ item: PriceItem }> {
    const { data } = await apiClient.patch<{ item: PriceItem }>(`/catalog/${itemGuid}`, body);
    return data;
  },

  async deleteItem(itemGuid: string): Promise<{ deleted: true }> {
    const { data } = await apiClient.delete<{ deleted: true }>(`/catalog/${itemGuid}`);
    return data;
  },

  // ---- Портфолио ----

  async createWork(
    providerGuid: string,
    body: { title: string; description?: string | null },
  ): Promise<{ work: PortfolioWork }> {
    const { data } = await apiClient.post<{ work: PortfolioWork }>(
      `/providers/${providerGuid}/works`, body,
    );
    return data;
  },

  async patchWork(
    workGuid: string,
    body: { title?: string; description?: string },
  ): Promise<{ work: PortfolioWork }> {
    const { data } = await apiClient.patch<{ work: PortfolioWork }>(`/portfolio/${workGuid}`, body);
    return data;
  },

  async deleteWork(workGuid: string): Promise<{ deleted: true }> {
    const { data } = await apiClient.delete<{ deleted: true }>(`/portfolio/${workGuid}`);
    return data;
  },

  async uploadWorkPhotos(workGuid: string, files: UploadFile[]): Promise<{ work: PortfolioWork }> {
    const form = new FormData();
    for (const f of files) {
      // @ts-expect-error React Native FormData file shape
      form.append('files', { uri: f.uri, name: f.name, type: f.type });
    }
    const { data } = await apiClient.post<{ work: PortfolioWork }>(
      `/portfolio/${workGuid}/photos`,
      form,
      { headers: { 'Content-Type': 'multipart/form-data' }, timeout: UPLOAD_TIMEOUT_MS },
    );
    return data;
  },

  async deleteWorkPhoto(photoId: number): Promise<{ work: PortfolioWork }> {
    const { data } = await apiClient.delete<{ work: PortfolioWork }>(`/portfolio/photos/${photoId}`);
    return data;
  },

  /** Публичная карточка продавца. */
  async getPublic(guid: string): Promise<{ provider: PublicProviderDetails & { city: City } }> {
    const { data } = await apiClient.get<{ provider: PublicProviderDetails & { city: City } }>(
      `/search/providers/${guid}`,
    );
    return data;
  },
};
