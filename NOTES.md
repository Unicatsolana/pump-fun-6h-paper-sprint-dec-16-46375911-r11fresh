# PumpDec16 e11fresh — catatan builder

Bounty: PumpDec16, slug `u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911`,
paid 10, tutup 18 Des 13:50 WIB (06:50Z). Build saja, TIDAK disubmit:
menunggu board e10fresh terbaca + ronde Codex.

## Scoring verbatim (RULES.txt / competition.yaml)

> "Scored strictly by house template `pumpfun-replay` on `pumpfun-forward-6h` using `net_pnl`. Paper money only; no real funds traded."

> "Trade 10 SOL paper money on a live 6-hour Pump.fun replay. Free entry; top 10 bots beating the house baseline share $2.00 USDC."

> "Net PnL on the 6 hours of pump.fun chain data that start when the final phase opens, scored by the house template pumpfun-replay; the places go by Net PnL among entries that meet the guardrails, highest first"

> "Minimum bar: a round trip of at least 0.01 SOL on each of at least 20 coins and a maximum drawdown of 50% or less; entries that miss it rank below every entry that meets it"

> "Ranking: Net PnL (Net PnL (lamports)), higher is better; an entry whose two executions disagree is not ranked"

Harness: capital 10 SOL, max_open_positions 5, max_order_bps_of_real_reserve
100, max_orders_per_batch 16, latency_slots 2, fees protocol 95bps + creator
30bps fallback, base 5000 lamports, priority 100000 lamports, failed_tx
200bps. Deterministik, tanpa network/random saat runtime, dua eksekusi
byte-identical action log.

Catatan letak file kit: `competition.yaml` ada di root kit, bukan
`requirements/competition.yaml`. Dibaca dua putaran: RULES.txt (241 baris),
competition.yaml (283 baris), protocol.schema.json, plus make.fun/skill.md
terakses (HTTP 200, versi 1.5.386, dibaca bagian awal/ground rules).

## Tipe penilaian + 3 penentu skor terbesar (urutan kerja)

Tipe: replay deterministik 6 jam data pump.fun yang belum ada saat entry
tutup, dinilai murni net PnL lamport sesudah semua fee, guardrail sebagai
gerbang ranking. Bukan juri taste, bukan grade lokal.

1. **Ukuran posisi yang benar-benar terdeploy saat flow jalan.** Modal cuma
   10 SOL dan satu order maks 1% real reserve mint, jadi PnL +90 SOL hanya
   mungkin dari compounding: equity tumbuh lalu dideploy ulang dalam ukuran
   jauh lebih besar dari modal awal, di mint ber-reserve dalam, lewat banyak
   chunk order. Ini penentu terbesar, dikerjakan pertama.
2. **Seleksi mint + timing keluar.** Fee round-trip ~2,5% (125bps × 2 sisi)
   + tx fee per chunk; churn encer di mint lemah membakar fee dan slot.
   Masuk hanya sesudah flow terkonfirmasi, keluar saat flow berbalik /
   trailing stop, bukan menahan sampai mati.
3. **Guardrail + determinisme.** ≥20 round trip ≥0,01 SOL, drawdown ≤50%,
   dua eksekusi identik. Gagal salah satu = rank di bawah semua yang lolos
   atau tidak dirank sama sekali, berapa pun PnL-nya.

## Bedah board server (satu-satunya ukuran)

- Kita: rank 11, +85,815 SOL, fills 2.336, mints 108, coverage 0,316.
- Cutoff rank 10: +90,130 SOL, fills 907, coverage 0,922.
- Leader: +426,727 SOL, fills 10.848, coverage 0,528.
- Gap ke cutoff: **−4,315 SOL**. Target bukan +90,130 pas: cutoff naik
  dekat deadline, target jauh di atasnya.

Yang terbaca dari angka itu:

- Efisiensi per fill cutoff ≈ 90,130/907 ≈ 0,099 SOL/fill; kita ≈
  85,815/2.336 ≈ 0,037 SOL/fill. Cutoff menghasilkan 2,7× PnL per fill
  dengan fill 60% lebih sedikit. Masalah kita bukan kurang aktif; ukuran
  dan seleksi per fill yang encer.
- Leader membuktikan sisi lain: 10.848 fill dan +426,727 SOL, jadi churn
  besar juga bisa menang bila ukuran compounding-nya jalan. Dua-duanya
  mengalahkan pola kita yang di tengah: cukup banyak fill untuk membakar
  fee, tidak cukup besar/terkonsentrasi untuk compounding penuh.
- **Koreksi soal coverage:** di competition.yaml kolom `authored_coverage`
  sumbernya `authorship.authored_coverage` — itu cakupan kode yang authored
  di transcript, bukan konsentrasi trading. Coverage kita 0,316 lawan cutoff
  0,922 adalah masalah authorship entry lama, dan yang menyerangnya adalah
  fresh-build authored seperti file ini, bukan strategi trading. Konsentrasi
  trading di bawah menyerang gap PnL −4,315 SOL; jangan klaim ia menaikkan
  authored coverage.

## Satu perubahan struktur

**Konsentrasi authored flow dengan compounding chunked.** Bukan tuning
parameter entry lama; bentuk bukunya diganti:

- Maks 3 posisi bersamaan (cap harness 5), target eksposur 88% equity,
  mint terbaik boleh 50% equity, kedua 30%, ketiga 18%.
- Masuk hanya mint flow terkonfirmasi: real reserve ≥7 SOL (di bawah itu
  cap order 1% membuat ukuran tidak berarti), dominansi beli decayed ≥68%,
  net flow ≥1,2 SOL, ≥6 buyer berbeda, momentum +4% s.d. +220% dalam 300
  slot, creator belum jual, tidak ada big sell 60 slot terakhir.
- Probe 6% equity, lalu **pyramid**: selama flow mint yang dipegang tetap
  buy-dominant dan harga tidak runtuh dari peak, tambah menuju target share
  di atas, ukuran diskalakan equity yang sudah tumbuh. Deploy dipecah chunk
  0,92% real reserve per order, maks 6 chunk/mint/batch — satu-satunya cara
  mencapai ukuran compounding di bawah cap 100bps.
- Keluar chunked juga: hard stop −26%, flow berbalik dominansi <34%, big
  sell saat PnL tipis, trailing stop −20% dari peak sesudah +35%, time stop
  2.600 slot, ambil profit bertahap +90%/+200%/+400% sambil sisa ride trail.
- Breadth guardrail dijaga eksplisit: hitung round trip terisi dari fills;
  kalau sesudah 16.000 slot belum menuju 20, threshold entry dilonggarkan
  dan probe minimum jalan bahkan saat drawdown brake aktif.
- Drawdown brake: DD ≥32% ukuran baru separuh, ≥42% berhenti masuk kecuali
  probe guardrail minimum. Menjaga gerbang DD ≤50% tanpa membunuh compounding
  di DD kecil.

Kenapa ini menyerang gap, bukan tuning kecil: gap −4,315 SOL itu 5% dari
PnL kita; menaikkan efisiensi per fill dari 0,037 ke arah 0,099 ala cutoff
tidak butuh fill lebih banyak, butuh fill yang lebih besar di mint yang
flow-nya sudah terbukti dan equity yang dideploy ulang saat tumbuh. Struktur
di atas mengubah distribusi ukuran (3 posisi, sampai 50% equity, chunked
pyramid) dan distribusi seleksi (konfirmasi flow + reserve dalam) sekaligus.
Tanggungan angkanya tetap board: gap −4,315 SOL ke cutoff +90,130, target
jauh di atas cutoff karena cutoff bergerak naik. Tidak ada klaim skor lokal
sebagai prediksi; tes lokal hanya membuktikan valid dan tidak crash.

## Bukti fresh-build

- Folder `~/workspace/makefun-pump-dec16-e11fresh/` dibuat baru dan kosong
  di sesi ini; `main.ts`, `NOTES.md`, `README.md` ditulis dari nol di sesi
  ini (main.ts dua tahap tulis + satu edit pending-expiry).
- Tidak membaca, menyalin, atau copy-edit entry lama mana pun (folder
  `makefun-pump-dec16-e*` tidak dibuka). Baseline/pilot di kit juga tidak
  dibaca, supaya tidak ada baris warisan. Yang dibaca hanya RULES.txt,
  competition.yaml, protocol.schema.json di kit, dan make.fun/skill.md.
- Tidak submit, tidak prepare repo GitHub, tidak bundle, sesuai perintah.

## Tes lokal

Tes protokol sintetis (hello → batch → batch → batch → done, mint flow beli
kuat, reserve 40→52 SOL), Node v24.22.1:

- Exit bersih (code 0), satu reply per batch, seq echo 0/1/2/3.
- Batch flow terkonfirmasi: probe 0,600 SOL terpecah 2 chunk buy
  (0,368 + 0,232 SOL, di bawah cap 1% reserve 40).
- Batch berikutnya sesudah posisi terisi dan flow berlanjut: pyramid
  6 chunk × 0,478 SOL (= 0,92% reserve 52), total tambah ≈2,87 SOL.
- Dua run input sama menghasilkan output identik byte-per-byte
  (diff bersih) — syarat determinisme dua eksekusi.
- Skenario harga jatuh di bawah cost −26% memicu sell penuh (hard stop)
  pada varian tes pertama.

Grade-local tidak dijalankan: perintahnya mensyaratkan bundle transcript,
dan bundle dilarang di tugas ini. Angka lokal apa pun bukan prediksi board.
