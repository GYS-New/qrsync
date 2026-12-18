/**
 * GET /api/oto-yikama/raporlar
 *
 * Oto Yıkama raporları için TAMAMLANDI yıkama kayıtlarını + agregasyonları döner.
 *
 * Query:
 *   firma_id     zorunlu
 *   baslangic    YYYY-MM-DD (varsayılan bugün - 30 gün)
 *   bitis        YYYY-MM-DD (varsayılan bugün)
 *   personel_id  opsiyonel — sadece bu kullanıcının yaptıkları
 *   plaka        opsiyonel — sadece bu plaka (tam eşleşme, snapshot)
 *   lokasyon_id  opsiyonel — sadece bu alt lokasyonda yapılanlar
 *   tip          'planli' | 'ekstra' | '' (boş = ikisi de)
 *
 * SA-only + firma için oto_yikama_aktif=true.
 */
import { NextRequest, NextResponse } from 'next/server'
import { createClient, createAdminClient } from '@/lib/supabase/server'
import { getFirmaModulDurumu } from '@/lib/firmalar/modulDurumu'
import { fetchAll } from '@/lib/supabase/fetchAll'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

function bugunTRDate(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Istanbul' }).format(new Date())
}

export async function GET(req: NextRequest) {
  const supabase = createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ ok: false, error: 'Yetkisiz' }, { status: 401 })

  const { data: me } = await supabase.from('users').select('id,rol,firma_id').eq('id', user.id).single()
  if (!me) return NextResponse.json({ ok: false, error: 'Kullanıcı bulunamadı' }, { status: 401 })

  const sp = req.nextUrl.searchParams
  const firmaId = sp.get('firma_id')
  if (!firmaId) return NextResponse.json({ ok: false, error: 'firma_id gerekli' }, { status: 400 })

  // SA dışı roller kendi firmasına bağlı
  const isSA = ['super_admin', 'alt_super_admin'].includes(me.rol)
  if (!isSA && firmaId !== me.firma_id) {
    return NextResponse.json({ ok: false, error: 'Bu firmaya erişim yok' }, { status: 403 })
  }

  const admin = createAdminClient()
  const modul = await getFirmaModulDurumu(admin, firmaId, 'oto_yikama_aktif')
  if (!modul) return NextResponse.json({ ok: false, error: 'Oto Yıkama modülü pasif' }, { status: 403 })

  const bugun = bugunTRDate()
  const baslangic = sp.get('baslangic') || new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString().slice(0, 10)
  const bitis = sp.get('bitis') || bugun
  const personelId = sp.get('personel_id') || null
  const plaka = sp.get('plaka') || null
  const lokasyonId = sp.get('lokasyon_id') || null
  const tip = sp.get('tip') || ''

  // 1) HEDEF — aralikta planlanan (ekstra=false) toplam gorev sayisi, durumdan
  // bagimsiz. Iki kaynak toplami: canli metadata + arsiv (30+ gun eski kayitlar
  // oto_yikama_arsivle() RPC'si ile ayri tabloya tasinir). personel/lokasyon/tip
  // filter'lari hedefi bozmasin — sadece plaka uygulanir.
  let hedefLiveQ = admin
    .from('oto_yikama_gorev_metadata')
    .select('gorev_id, arac:arac_id!inner(firma_id)', { count: 'exact', head: true })
    .eq('ekstra', false)
    .gte('hedef_tarih', baslangic)
    .lte('hedef_tarih', bitis)
    .eq('arac.firma_id', firmaId)
  if (plaka) hedefLiveQ = hedefLiveQ.eq('plaka_snapshot', plaka)
  let hedefArsivQ = admin
    .from('oto_yikama_arsiv')
    .select('gorev_id', { count: 'exact', head: true })
    .eq('ekstra', false)
    .eq('firma_id', firmaId)
    .gte('hedef_tarih', baslangic)
    .lte('hedef_tarih', bitis)
  if (plaka) hedefArsivQ = hedefArsivQ.eq('plaka_snapshot', plaka)
  const [hedefLiveRes, hedefArsivRes] = await Promise.all([hedefLiveQ, hedefArsivQ])
  const hedef = (hedefLiveRes.count ?? 0) + (hedefArsivRes.count ?? 0)

  // 2a) CANLI metadata (son ~30 gun). PostgREST max_rows=1000 oldugu icin
  // fetchAll ile paginate — uzun araliklarda sayfa KPI'lari eksiliyordu.
  const metaRows = await fetchAll<any>(() => {
    let q = admin
      .from('oto_yikama_gorev_metadata')
      .select('gorev_id, arac_id, plaka_snapshot, hedef_tarih, ekstra, onay_durumu')
      .gte('hedef_tarih', baslangic)
      .lte('hedef_tarih', bitis)
    if (plaka) q = q.eq('plaka_snapshot', plaka)
    if (tip === 'ekstra') q = q.eq('ekstra', true)
    if (tip === 'planli') q = q.eq('ekstra', false)
    return q
  })

  // 2b) ARSIV — canli metadata disinda aralikta kalan yikama kayitlari.
  // Gorevler tablosu + metadata birlesimi tek satirda; firma_id/durum dogrudan
  // kolon oldugu icin ekstra embed gerekmez. Yine 1000 cap icin fetchAll.
  const arsivRows = await fetchAll<any>(() => {
    let q = admin
      .from('oto_yikama_arsiv')
      .select(`
        gorev_id, firma_id, durum, baslatilma_tarihi, tamamlanma_tarihi,
        tamamlanma_suresi_saniye, lokasyon_id, islemi_yapan_id,
        arac_id, plaka_snapshot, hedef_tarih, ekstra, onay_durumu
      `)
      .eq('firma_id', firmaId)
      .eq('durum', 'TAMAMLANDI')
      .gte('hedef_tarih', baslangic)
      .lte('hedef_tarih', bitis)
    if (plaka) q = q.eq('plaka_snapshot', plaka)
    if (tip === 'ekstra') q = q.eq('ekstra', true)
    if (tip === 'planli') q = q.eq('ekstra', false)
    if (lokasyonId) q = q.eq('lokasyon_id', lokasyonId)
    if (personelId) q = q.eq('islemi_yapan_id', personelId)
    return q
  })

  if (metaRows.length === 0 && arsivRows.length === 0) {
    return NextResponse.json({ ok: true, baslangic, bitis, data: [], agg: emptyAgg(hedef) })
  }

  // 3) CANLI gorevler — sadece TAMAMLANDI + firma. Cloudflare 8KB HTTP
  // request-line limiti nedeniyle 100'luk chunk. Arsiv satirlari zaten
  // gorev bilgilerini tasidigi icin burada canliyi cekiyoruz.
  const gorevIds = metaRows.map(m => m.gorev_id)
  const gorevlerAll: any[] = []
  if (gorevIds.length > 0) {
    const CHUNK = 100
    for (let i = 0; i < gorevIds.length; i += CHUNK) {
      const slice = gorevIds.slice(i, i + CHUNK)
      let gQ = admin
        .from('gorevler')
        .select(`
          id, durum, baslatilma_tarihi, tamamlanma_tarihi, tamamlanma_suresi_saniye,
          olusturma_tarihi, lokasyon_id, islemi_yapan_id
        `)
        .in('id', slice)
        .eq('firma_id', firmaId)
        .eq('durum', 'TAMAMLANDI')
      if (lokasyonId) gQ = gQ.eq('lokasyon_id', lokasyonId)
      if (personelId) gQ = gQ.eq('islemi_yapan_id', personelId)
      const { data, error } = await gQ
      if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 })
      if (data && data.length > 0) gorevlerAll.push(...data)
    }
  }
  const gMap = new Map((gorevlerAll as any[]).map((g: any) => [g.id, g]))

  // 4) Lookup tablolari (araclar + users + lokasyonlar) — iki kaynak icin ortak
  const aracIdsSet = new Set<string>()
  for (const m of metaRows) if (m.arac_id) aracIdsSet.add(m.arac_id)
  for (const a of arsivRows) if (a.arac_id) aracIdsSet.add(a.arac_id)
  const aracIds = [...aracIdsSet]

  const userIdsSet = new Set<string>()
  for (const g of gorevlerAll) if (g.islemi_yapan_id) userIdsSet.add(g.islemi_yapan_id)
  for (const a of arsivRows) if (a.islemi_yapan_id) userIdsSet.add(a.islemi_yapan_id)
  const kullaniciIds = [...userIdsSet]

  const lokIdsSet = new Set<string>()
  for (const g of gorevlerAll) if (g.lokasyon_id) lokIdsSet.add(g.lokasyon_id)
  for (const a of arsivRows) if (a.lokasyon_id) lokIdsSet.add(a.lokasyon_id)
  const lokIds = [...lokIdsSet]

  // .in('id', [...]) UUID'leri URL query string'ine gider; Cloudflare 8KB
  // HTTP request-line limitini asmamak icin 150'lik chunk (150 UUID ~5.5KB).
  async function fetchInChunks<T>(table: string, cols: string, ids: string[], chunk = 150): Promise<T[]> {
    if (ids.length === 0) return []
    const out: T[] = []
    for (let i = 0; i < ids.length; i += chunk) {
      const slice = ids.slice(i, i + chunk)
      const { data, error } = await admin.from(table).select(cols).in('id', slice)
      if (error) throw new Error(`${table} lookup: ${error.message}`)
      if (data && data.length) out.push(...(data as any[]))
    }
    return out
  }
  const [aracData, userData, lokData] = await Promise.all([
    fetchInChunks<any>('araclar', 'id, plaka, departman, kullanici_adi_soyadi, yikama_gunleri', aracIds),
    fetchInChunks<any>('users', 'id, isim_soyisim', kullaniciIds),
    fetchInChunks<any>('lokasyonlar', 'id, tanim', lokIds),
  ])
  const aracMap = new Map(aracData.map((a: any) => [a.id, a]))
  const userMap = new Map(userData.map((u: any) => [u.id, u.isim_soyisim ?? '—']))
  const lokMap = new Map(lokData.map((l: any) => [l.id, l.tanim]))

  function hesaplaSure(baslatilma: string | null, tamamlanma: string | null, mevcut: number | null): number {
    if (mevcut && mevcut > 0) return mevcut
    if (baslatilma && tamamlanma) {
      return Math.max(0, Math.floor((new Date(tamamlanma).getTime() - new Date(baslatilma).getTime()) / 1000))
    }
    return 0
  }

  // 5) CANLI + ARSIV birlestir — ayni data sekli
  const canliData = metaRows
    .filter(m => gMap.has(m.gorev_id))
    .map(m => {
      const g: any = gMap.get(m.gorev_id)
      const a: any = aracMap.get(m.arac_id as string)
      const lokasyonTam = (g.lokasyon_id ? lokMap.get(g.lokasyon_id) : null) ?? '—'
      const personelAd = g.islemi_yapan_id ? (userMap.get(g.islemi_yapan_id) ?? '—') : '—'
      return {
        gorev_id: m.gorev_id,
        plaka: m.plaka_snapshot,
        departman: a?.departman ?? null,
        arac_sahibi: a?.kullanici_adi_soyadi ?? null,
        yikama_gunleri: Array.isArray(a?.yikama_gunleri) ? a.yikama_gunleri : [],
        personel: personelAd,
        personel_id: g.islemi_yapan_id ?? null,
        lokasyon: lokasyonTam,
        lokasyon_id: g.lokasyon_id ?? null,
        ust_lokasyon: null,
        hedef_tarih: m.hedef_tarih,
        baslatilma_tarihi: g.baslatilma_tarihi,
        tamamlanma_tarihi: g.tamamlanma_tarihi,
        tamamlanma_suresi_saniye: hesaplaSure(g.baslatilma_tarihi, g.tamamlanma_tarihi, g.tamamlanma_suresi_saniye),
        ekstra: !!(m as any).ekstra,
        onay_durumu: (m as any).onay_durumu as string | undefined,
      }
    })

  const arsivData = arsivRows.map((r: any) => {
    const a: any = aracMap.get(r.arac_id as string)
    const lokasyonTam = (r.lokasyon_id ? lokMap.get(r.lokasyon_id) : null) ?? '—'
    const personelAd = r.islemi_yapan_id ? (userMap.get(r.islemi_yapan_id) ?? '—') : '—'
    return {
      gorev_id: r.gorev_id,
      plaka: r.plaka_snapshot,
      departman: a?.departman ?? null,
      arac_sahibi: a?.kullanici_adi_soyadi ?? null,
      yikama_gunleri: Array.isArray(a?.yikama_gunleri) ? a.yikama_gunleri : [],
      personel: personelAd,
      personel_id: r.islemi_yapan_id ?? null,
      lokasyon: lokasyonTam,
      lokasyon_id: r.lokasyon_id ?? null,
      ust_lokasyon: null,
      hedef_tarih: r.hedef_tarih,
      baslatilma_tarihi: r.baslatilma_tarihi,
      tamamlanma_tarihi: r.tamamlanma_tarihi,
      tamamlanma_suresi_saniye: hesaplaSure(r.baslatilma_tarihi, r.tamamlanma_tarihi, r.tamamlanma_suresi_saniye),
      ekstra: !!r.ekstra,
      onay_durumu: (r.onay_durumu as string | undefined) ?? undefined,
    }
  })

  const data = [...canliData, ...arsivData]
    .sort((a, b) => (b.tamamlanma_tarihi ?? '').localeCompare(a.tamamlanma_tarihi ?? ''))

  if (data.length === 0) {
    return NextResponse.json({ ok: true, baslangic, bitis, data: [], agg: emptyAgg(hedef) })
  }

  // 6) Agregasyonlar — hedef en basta hesaplandi
  // Kural: 3 kategori — Planli / Plansiz / Ekstra
  //   • Planli   = ekstra=false (cron plani)
  //   • Plansiz  = ekstra=true AND onay_durumu='ONAYSIZ' (kayitli plaka manuel yikama)
  //   • Ekstra   = onay_durumu IN ('ONAY_BEKLIYOR', 'ONAYLANDI') — tanimsiz plaka
  //                akisindaki yikama; onay bekliyor VEYA onaylanmis hepsi Ekstra
  //                kategorisinde kalir (onay sadece arac ekleme karari, yikamanin
  //                kategorisini degistirmez).
  //   • Toplam   = Planli + Plansiz + Ekstra
  //   • Hedef    = sadece Planli (degismedi)
  const isEkstraTanimsiz = (d: any) =>
    d.onay_durumu === 'ONAY_BEKLIYOR' || d.onay_durumu === 'ONAYLANDI'
  const agg = {
    hedef,
    toplam: data.length,
    planli: data.filter(d => !d.ekstra).length,
    ekstra: data.filter(d => d.ekstra && !isEkstraTanimsiz(d)).length,
    ekstra_onay_bekleyen: data.filter(d => isEkstraTanimsiz(d)).length,
    personel_sayisi: new Set(data.map(d => d.personel_id).filter(Boolean)).size,
    plaka_sayisi: new Set(data.map(d => d.plaka).filter(Boolean)).size,
    toplam_sure_saniye: data.reduce((s, d) => s + (d.tamamlanma_suresi_saniye ?? 0), 0),
    ortalama_sure_saniye: data.length > 0
      ? Math.round(data.reduce((s, d) => s + (d.tamamlanma_suresi_saniye ?? 0), 0) / data.length)
      : 0,
    gunluk_trend: buildGunlukTrend(data),
    saatlik_trend: buildSaatlikTrend(data),
    personel_top: buildKisiAgg(data),
    plaka_top: buildPlakaAgg(data),
    lokasyon_dagilim: buildLokasyonAgg(data),
  }

  // Filter dropdown'ları için: personel listesi + plaka listesi + lokasyon listesi
  const filterMeta = {
    personeller: kullaniciIds
      .map(id => ({ id, ad: userMap.get(id) ?? '—' }))
      .sort((a, b) => a.ad.localeCompare(b.ad, 'tr')),
    plakalar: [...new Set([
      ...metaRows.map(m => m.plaka_snapshot),
      ...arsivRows.map((r: any) => r.plaka_snapshot as string),
    ].filter(Boolean))]
      .sort((a, b) => a.localeCompare(b, 'tr')),
  }

  return NextResponse.json({ ok: true, baslangic, bitis, data, agg, filter_meta: filterMeta })
}

function emptyAgg(hedef = 0) {
  return {
    hedef,
    toplam: 0, planli: 0, ekstra: 0, ekstra_onay_bekleyen: 0,
    personel_sayisi: 0, plaka_sayisi: 0,
    toplam_sure_saniye: 0, ortalama_sure_saniye: 0,
    gunluk_trend: [], saatlik_trend: [],
    personel_top: [], plaka_top: [], lokasyon_dagilim: [],
  }
}

type Row = {
  hedef_tarih: string; ekstra: boolean; personel: string; personel_id: string | null
  plaka: string; lokasyon: string; baslatilma_tarihi?: string | null
  onay_durumu?: string
}

function isEkstraTanimsizRow(r: Row): boolean {
  return r.onay_durumu === 'ONAY_BEKLIYOR' || r.onay_durumu === 'ONAYLANDI'
}

// 08:00-18:00 TR saatleri arası saatlik bucket (11 nokta).
// 3 seri: planli (ekstra=false), plansiz (ekstra=true & !tanimsiz), ekstra (tanimsiz)
// baslatilma_tarihi'nin TR saati hesaba katılır; başlamamış görevler atlanır.
function buildSaatlikTrend(rows: Row[]) {
  const SAATLER = [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18]
  const map = new Map<number, { planli: number; plansiz: number; ekstra: number }>()
  for (const s of SAATLER) map.set(s, { planli: 0, plansiz: 0, ekstra: 0 })

  for (const r of rows) {
    if (!r.baslatilma_tarihi) continue
    const trSaat = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Istanbul', hour: '2-digit', hour12: false,
    }).format(new Date(r.baslatilma_tarihi))
    const saat = parseInt(trSaat, 10)
    if (!Number.isFinite(saat)) continue
    if (saat < 8 || saat > 18) continue
    const bucket = map.get(saat)!
    if (isEkstraTanimsizRow(r))      bucket.ekstra++
    else if (r.ekstra)               bucket.plansiz++
    else                             bucket.planli++
  }

  return SAATLER.map(s => ({
    saat: `${String(s).padStart(2, '0')}:00`,
    planli: map.get(s)!.planli,
    plansiz: map.get(s)!.plansiz,
    ekstra: map.get(s)!.ekstra,
  }))
}

function buildGunlukTrend(rows: Row[]) {
  // 3 seri: planli / plansiz / ekstra (tanimsiz)
  // NOT: 'ekstra' alan adi geriye uyum icin plansiz+tanimsiz TOPLAMINI
  // saklamiyor — mevcut client alani ('plansiz' anlaminda) ile karismasin
  // diye 'ekstra_tanimsiz' alani yeni eklendi. 'ekstra' = plansiz'i belirtir
  // (eski gunlerdeki 'ekstra' anlami).
  const map = new Map<string, { planli: number; ekstra: number; ekstra_tanimsiz: number }>()
  for (const r of rows) {
    const t = r.hedef_tarih
    const ex = map.get(t) ?? { planli: 0, ekstra: 0, ekstra_tanimsiz: 0 }
    if (isEkstraTanimsizRow(r))   ex.ekstra_tanimsiz++
    else if (r.ekstra)            ex.ekstra++
    else                          ex.planli++
    map.set(t, ex)
  }
  return Array.from(map.entries())
    .map(([tarih, v]) => ({
      tarih,
      planli: v.planli,
      ekstra: v.ekstra,
      ekstra_tanimsiz: v.ekstra_tanimsiz,
      toplam: v.planli + v.ekstra + v.ekstra_tanimsiz,
    }))
    .sort((a, b) => a.tarih.localeCompare(b.tarih))
}

function buildKisiAgg(rows: Row[]) {
  const map = new Map<string, { ad: string; adet: number }>()
  for (const r of rows) {
    if (!r.personel_id) continue
    const ex = map.get(r.personel_id) ?? { ad: r.personel, adet: 0 }
    ex.adet++
    map.set(r.personel_id, ex)
  }
  return Array.from(map.entries())
    .map(([id, v]) => ({ personel_id: id, personel: v.ad, adet: v.adet }))
    .sort((a, b) => b.adet - a.adet)
    .slice(0, 10)
}

function buildPlakaAgg(rows: Row[]) {
  const map = new Map<string, number>()
  for (const r of rows) {
    map.set(r.plaka, (map.get(r.plaka) ?? 0) + 1)
  }
  return Array.from(map.entries())
    .map(([plaka, adet]) => ({ plaka, adet }))
    .sort((a, b) => b.adet - a.adet)
    .slice(0, 10)
}

function buildLokasyonAgg(rows: Row[]) {
  const map = new Map<string, number>()
  for (const r of rows) {
    map.set(r.lokasyon, (map.get(r.lokasyon) ?? 0) + 1)
  }
  return Array.from(map.entries())
    .map(([lokasyon, adet]) => ({ lokasyon, adet }))
    .sort((a, b) => b.adet - a.adet)
}
