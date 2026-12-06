import { Stack, router, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Keyboard, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { ApiError, dictsApi, providersApi } from '@/api';
import type { StoreBody } from '@/api/providers';
import type { City } from '@/api/types';
import { Button } from '@/components/Button';
import { Card } from '@/components/Card';
import { CityPicker } from '@/components/CityPicker';
import { ErrorBanner, Loader } from '@/components/Feedback';
import { Field, Input, SelectField } from '@/components/Field';
import { Screen } from '@/components/Screen';
import { space } from '@/theme';
import { confirmDestructive, showThen } from '@/utils/alert';
import { parseCoord, splitCoordPaste } from '@/utils/coords';
import { dictName } from '@/utils/i18nDict';
import { useLang } from '@/utils/lang';
import { useOnTop } from '@/utils/nav';

// Пределы сервера (routers/r27_seller.py).
const NAME_MAX = 200;
const ADDRESS_MAX = 500;
const PHONE_MAX = 20;
const HOURS_MAX = 200;

/** Магазин продавца: город, адрес, телефон, часы, точка на карте. */
export default function StoreFormScreen() {
  const { t } = useTranslation();
  const lang = useLang();
  const { providerGuid, storeGuid } = useLocalSearchParams<{ providerGuid: string; storeGuid?: string }>();
  const onTop = useOnTop();

  const [cities, setCities] = useState<City[]>([]);
  const [savedGuid, setSavedGuid] = useState<string | null>(storeGuid || null);
  const [city, setCity] = useState<City | null>(null);
  const [name, setName] = useState('');
  const [address, setAddress] = useState('');
  const [phone, setPhone] = useState('');
  const [hours, setHours] = useState('');
  const [lat, setLat] = useState('');
  const [lng, setLng] = useState('');

  const [cityOpen, setCityOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [cityList, full] = await Promise.all([dictsApi.cities(), providersApi.get(providerGuid)]);
      setCities(cityList.items);
      const store = storeGuid ? full.provider.stores.find((s) => s.guid === storeGuid) : undefined;
      if (store) {
        setCity(cityList.items.find((c) => c.id === store.city.id) ?? store.city);
        setName(store.name ?? '');
        setAddress(store.address);
        setPhone(store.phone ?? '');
        setHours(store.hours ?? '');
        setLat(store.latitude != null ? String(store.latitude) : '');
        setLng(store.longitude != null ? String(store.longitude) : '');
      } else if (storeGuid) {
        setLoadError(t('owner.store_not_found'));
      } else {
        // Новый магазин — по умолчанию в домашнем городе продавца.
        setCity(cityList.items.find((c) => c.id === full.provider.city_id) ?? null);
        setPhone(full.provider.phone ?? '');
      }
    } catch (e) {
      setLoadError(e instanceof ApiError ? e.message : t('common.error_generic'));
    } finally {
      setLoading(false);
    }
  }, [providerGuid, storeGuid, t]);

  const loaded = useRef(false);
  useEffect(() => {
    if (loaded.current) return;
    loaded.current = true;
    void load();
  }, [load]);

  const onCoordChange = (field: 'lat' | 'lng', raw: string) => {
    const next = splitCoordPaste(field === 'lat' ? lat : lng, raw);
    if (typeof next !== 'string') {
      setLat(next.lat);
      setLng(next.lng);
    } else if (field === 'lat') setLat(next);
    else setLng(next);
  };

  const saveLock = useRef(false);

  const submit = async () => {
    if (saveLock.current) return;
    const latitude = parseCoord(lat, 90);
    const longitude = parseCoord(lng, 180);
    let problem: string | null = null;
    if (!city) problem = t('owner.provider_city_required');
    else if (!address.trim()) problem = t('owner.store_address_required');
    else if (latitude === undefined) problem = t('owner.latitude_invalid');
    else if (longitude === undefined) problem = t('owner.longitude_invalid');
    else if ((latitude === null) !== (longitude === null)) problem = t('owner.coordinates_both_required');
    setFieldError(problem);
    if (problem || !city) return;

    const body: StoreBody = {
      city_id: city.id,
      name: name.trim() || null,
      address: address.trim(),
      phone: phone.trim() || null,
      hours: hours.trim() || null,
      latitude: latitude ?? null,
      longitude: longitude ?? null,
    };
    saveLock.current = true;
    Keyboard.dismiss();
    setSaving(true);
    setError(null);
    try {
      if (savedGuid) {
        await providersApi.patchStore(savedGuid, body);
      } else {
        const res = await providersApi.createStore(providerGuid, body);
        setSavedGuid(res.guid);
      }
    } catch (e) {
      setError(e instanceof ApiError ? e.message : t('common.error_generic'));
      setSaving(false);
      saveLock.current = false;
      return;
    }
    setSaving(false);
    if (!onTop.current) {
      saveLock.current = false;
      return;
    }
    showThen(t('common.saved'), undefined, () => {
      if (!onTop.current) return;
      if (router.canGoBack()) router.back();
      else router.replace('/my-listings');
    });
  };

  const remove = () => {
    if (!savedGuid || saveLock.current) return;
    const guid = savedGuid;
    confirmDestructive(t('owner.store_delete_title'), t('owner.store_delete_text'), async () => {
      setDeleting(true);
      setError(null);
      try {
        await providersApi.deleteStore(guid);
      } catch (e) {
        setError(e instanceof ApiError ? e.message : t('common.error_generic'));
        setDeleting(false);
        return;
      }
      if (!onTop.current) return;
      if (router.canGoBack()) router.back();
      else router.replace('/my-listings');
    });
  };

  const title = t(savedGuid ? 'owner.store_form_edit' : 'owner.store_form_new');
  const header = <Stack.Screen options={{ headerShown: true, title }} />;

  if (loading) {
    return (
      <Screen>
        {header}
        <Loader />
      </Screen>
    );
  }
  if (loadError) {
    return (
      <Screen scroll>
        {header}
        <ErrorBanner message={loadError} />
        <Button label={t('common.retry')} variant="outline" onPress={() => void load()} />
      </Screen>
    );
  }

  return (
    <Screen
      scroll
      footer={
        <View style={styles.footer}>
          <ErrorBanner message={error ?? fieldError} />
          <Button label={t('common.save')} onPress={submit} busy={saving} disabled={deleting} />
        </View>
      }
    >
      {header}
      <Card>
        <Field label={t('owner.venue_city_label')}>
          <SelectField
            value={city ? dictName(city, lang) : null}
            placeholder={t('owner.venue_city_placeholder')}
            onPress={() => {
              Keyboard.dismiss();
              setCityOpen(true);
            }}
          />
        </Field>
        <Field label={t('owner.provider_address_label')}>
          <Input
            value={address}
            onChangeText={setAddress}
            placeholder={t('owner.provider_address_placeholder')}
            accessibilityLabel={t('owner.provider_address_label')}
            maxLength={ADDRESS_MAX}
          />
        </Field>
        <Field label={t('owner.store_name_label')}>
          <Input
            value={name}
            onChangeText={setName}
            placeholder={t('owner.store_name_placeholder')}
            accessibilityLabel={t('owner.store_name_label')}
            maxLength={NAME_MAX}
          />
        </Field>
        <Field label={t('owner.provider_phone_label')}>
          <Input
            value={phone}
            onChangeText={setPhone}
            placeholder={t('owner.venue_phone_placeholder')}
            accessibilityLabel={t('owner.provider_phone_label')}
            maxLength={PHONE_MAX}
            keyboardType="phone-pad"
          />
        </Field>
        <Field label={t('owner.store_hours_label')}>
          <Input
            value={hours}
            onChangeText={setHours}
            placeholder={t('owner.store_hours_placeholder')}
            accessibilityLabel={t('owner.store_hours_label')}
            maxLength={HOURS_MAX}
          />
        </Field>
      </Card>

      <Card>
        <Field label={t('owner.coordinates_label')} hint={t('owner.provider_coordinates_hint')}>
          <View style={styles.pair}>
            <Input
              value={lat}
              onChangeText={(v) => onCoordChange('lat', v)}
              placeholder={t('owner.latitude')}
              accessibilityLabel={t('owner.latitude')}
              keyboardType="numbers-and-punctuation"
              autoCorrect={false}
              style={styles.half}
            />
            <Input
              value={lng}
              onChangeText={(v) => onCoordChange('lng', v)}
              placeholder={t('owner.longitude')}
              accessibilityLabel={t('owner.longitude')}
              keyboardType="numbers-and-punctuation"
              autoCorrect={false}
              style={styles.half}
            />
          </View>
        </Field>
      </Card>

      {savedGuid ? (
        <Button
          label={t('owner.store_delete')}
          variant="outline"
          tone="danger"
          onPress={remove}
          busy={deleting}
          disabled={saving}
          style={styles.remove}
        />
      ) : null}

      <CityPicker
        visible={cityOpen}
        cities={cities}
        selectedId={city?.id}
        onSelect={setCity}
        onClose={() => setCityOpen(false)}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  footer: { flex: 1, gap: 8 },
  pair: { flexDirection: 'row', gap: space.gap },
  half: { flex: 1, minWidth: 0 },
  remove: { marginTop: space.gap },
});
