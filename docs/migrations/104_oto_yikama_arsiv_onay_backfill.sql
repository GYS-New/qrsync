-- Migration 104: oto_yikama_arsiv eski satirlar icin onay_durumu heuristic backfill
--
-- Migration 103 oncesinde arsivlenmis satirlarin onay_durumu NULL kaldi. Rapor
-- sayfasindaki "Kayitsiz" KPI'si yalnizca canli metadata'daki ONAYLANDI
-- satirlarini sayiyordu — eski arsiv katkisi yok.
--
-- Heuristic: Tanimsiz plaka onay akisindan olusturulan araclar frekans plansiz
-- (yikama_frekans_tip = NULL) olarak eklenir — bkz. app/api/oto-yikama/
-- onay-bekleyen/[id]/route.ts (yeniArac.yikama_frekans_tip: null).
-- Dolayisiyla eski arsivde:
--
--   • ekstra=true + arac.yikama_frekans_tip IS NULL → ONAYLANDI (Kayitsiz)
--   • ekstra=true + arac.yikama_frekans_tip IS NOT NULL → ONAYSIZ (Plansiz)
--   • ekstra=false → NULL kalir (Planli; onay_durumu alani anlamsiz)
--
-- Heuristik snirlari: Kullanici bir Kayitsiz araci sonradan Excel ile
-- HAFTALIK/BIHAFTA/AYLIK yapmissa ONAYSIZ kategorisine dusurur; tam tersi
-- de mumkundur. Bu kabul edilebilir (eski veri icin tahmin, yeni veri
-- RPC'de dogru tasinir).

UPDATE oto_yikama_arsiv oy
SET onay_durumu = 'ONAYLANDI'
FROM araclar a
WHERE oy.arac_id = a.id
  AND oy.onay_durumu IS NULL
  AND oy.ekstra = true
  AND a.yikama_frekans_tip IS NULL;

UPDATE oto_yikama_arsiv oy
SET onay_durumu = 'ONAYSIZ'
FROM araclar a
WHERE oy.arac_id = a.id
  AND oy.onay_durumu IS NULL
  AND oy.ekstra = true
  AND a.yikama_frekans_tip IS NOT NULL;
