import { apiClient } from './client';
import type {
  CategoryBrief, City, Photo, PortfolioWork, PriceItem, PriceUnit,
  ProviderAttr, ProviderVerification, PublicProviderDetails, Socials,
} from './types';

type UploadFile = { uri: string; name: string; type: string };

/** Время на загрузку пачки фото: две минуты вместо общих двадцати секунд. */
const UPLOAD_TIMEOUT_MS = 120000;

export interface ProviderBody {
  category_id: number;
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
}

export type ProviderPatchBody = Partial<ProviderBody> & { is_active?: boolean };

export interface OwnerProviderFull {
  id: number;
  guid: string;
  category_id: number;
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
  /** БИН/ИИН и проверка админом — для значка «Проверенный». */
  verification?: ProviderVerification;
}

export interface MyProvider
  extends Omit<OwnerProviderFull, 'photos' | 'attrs' | 'items' | 'works' | 'verification'> {
  category: CategoryBrief;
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

/** CRUD объявления владельцем + публичные детали для карточки. */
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
        items: items.map(({ name, unit, price, description, photo_path, thumb_path, is_published }) => ({
          name, unit, price,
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

  /** Публичные детали объявления (карточка магазина или бригады). */
  async getPublic(guid: string): Promise<{ provider: PublicProviderDetails & { city: City } }> {
    const { data } = await apiClient.get<{ provider: PublicProviderDetails & { city: City } }>(
      `/search/providers/${guid}`,
    );
    return data;
  },
};
