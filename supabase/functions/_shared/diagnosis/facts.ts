import type {
  CategoryDef,
  DetectedFact,
  EvidenceItem,
  FactExtractionResult,
  SymptomDef,
  TelemetrySnapshot,
} from './types.ts';

export const KNOWLEDGE_BASE_VERSION = '2026.12.1';
export const EDGE_ENGINE_VERSION = '2.0.0-edge';
export const TELEMETRY_SCHEMA_VERSION = '1.0';

export const TELEMETRY_THRESHOLDS = {
  cpu_high_pct: 85.0,
  cpu_elevated_pct: 75.0,
  ram_high_pct: 85.0,
  ram_elevated_pct: 75.0,
  storage_critical_pct: 90.0,
  storage_warning_pct: 80.0,
  cpu_temp_high_c: 85.0,
  gpu_temp_high_c: 85.0,
  gpu_util_high_pct: 90.0,
  battery_health_low_pct: 60.0,
  battery_critical_pct: 15.0,
  cpu_throttle_freq_mhz: 1200.0,
} as const;

export const CATEGORIES: readonly CategoryDef[] = [
  {
    id: 'performa',
    name: 'Performa & Memori',
    description: 'Komputer terasa lambat, penggunaan RAM tinggi, atau ruang penyimpanan penuh.',
  },
  {
    id: 'suhu_daya',
    name: 'Suhu, Pendinginan & Daya',
    description:
      'Perangkat cepat panas (overheating), kipas berisik, baterai boros, atau mati mendadak.',
  },
  {
    id: 'boot_sistem',
    name: 'Booting & Stabilitas Sistem',
    description:
      'Komputer gagal masuk sistem operasi, mengalami freeze total, atau layar biru (BSOD).',
  },
  {
    id: 'jaringan',
    name: 'Jaringan & Konektivitas',
    description:
      'Wi-Fi tidak terdeteksi, koneksi kabel LAN bermasalah, atau internet gagal tersambung.',
  },
  {
    id: 'tampilan_audio',
    name: 'Tampilan & Audio',
    description: 'Layar berkedip, muncul artefak grafis, atau suara tidak keluar dari speaker.',
  },
  {
    id: 'perangkat_lunak',
    name: 'Aplikasi & Sistem Operasi',
    description: 'Program sering menutup sendiri (crash) atau muncul pesan kesalahan berkas sistem.',
  },
];

export const SYMPTOMS: readonly SymptomDef[] = [
  {
    id: 'G01',
    label: 'Laptop atau komputer terasa lambat saat membuka aplikasi',
    description:
      'Respon klik terasa tertunda dan perpindahan antar jendela aplikasi berjalan tersendat.',
    category_ids: ['performa'],
  },
  {
    id: 'G02',
    label: 'Penggunaan RAM terlihat tinggi (di atas 85%) pada pengelola tugas',
    description: 'Task Manager atau Activity Monitor menunjukkan kapasitas memori fisik hampir penuh.',
    category_ids: ['performa', 'boot_sistem'],
  },
  {
    id: 'G03',
    label: 'Banyak aplikasi berjalan otomatis di latar belakang atau startup',
    description:
      'Program seperti chat, updater, atau launcher aktif sejak komputer baru dinyalakan.',
    category_ids: ['performa'],
  },
  {
    id: 'G04',
    label: 'Penggunaan disk mencapai 100% atau lampu indikator hard disk terus menyala',
    description: 'Aktivitas baca/tulis penyimpanan tinggi terus-menerus meski tidak menyalin berkas.',
    category_ids: ['performa', 'boot_sistem'],
  },
  {
    id: 'G05',
    label: 'Kapasitas ruang penyimpanan utama tersisa kurang dari 10%',
    description: 'Drive sistem (misalnya Local Disk C:) hampir penuh dan berwarna merah.',
    category_ids: ['performa'],
  },
  {
    id: 'G06',
    label: 'Bodi laptop atau casing komputer terasa sangat panas saat disentuh',
    description:
      'Suhu di area keyboard, bagian bawah laptop, atau sisi pembuangan udara terasa menyengat.',
    category_ids: ['suhu_daya'],
  },
  {
    id: 'G07',
    label: 'Kipas pendingin berputar sangat kencang dan terdengar berisik terus-menerus',
    description:
      'Suara kipas terdengar keras bahkan saat hanya membuka browser atau dokumen ringan.',
    category_ids: ['suhu_daya'],
  },
  {
    id: 'G08',
    label: 'Komputer mati mendadak tanpa proses shutdown saat beban kerja berat',
    description:
      'Perangkat langsung padam saat bermain game, merender video, atau membuka banyak tab.',
    category_ids: ['suhu_daya'],
  },
  {
    id: 'G09',
    label: 'Performa menurun drastis setelah perangkat dipakai sekitar 15 hingga 30 menit',
    description: 'Awalnya lancar saat baru dinyalakan, lalu menjadi sangat lambat ketika mulai panas.',
    category_ids: ['suhu_daya', 'performa'],
  },
  {
    id: 'G10',
    label: 'Komputer tidak bisa masuk ke sistem operasi (gagal booting)',
    description:
      'Proses menyala berhenti di logo produsen atau kembali mengulang restart berulang kali.',
    category_ids: ['boot_sistem'],
  },
  {
    id: 'G11',
    label:
      "Muncul pesan 'No Bootable Device', 'Operating System Not Found', atau layar hitam berkedip",
    description:
      'Firmware BIOS/UEFI tidak menemukan sistem operasi atau media penyimpanan booting.',
    category_ids: ['boot_sistem'],
  },
  {
    id: 'G12',
    label:
      'Lampu indikator daya menyala tetapi layar tetap gelap atau terdengar bunyi beep berulang',
    description: 'Kipas dan LED power aktif, namun tampilan monitor tidak muncul sama sekali.',
    category_ids: ['boot_sistem'],
  },
  {
    id: 'G13',
    label: 'Proses menyalakan komputer membutuhkan waktu lebih dari 3 menit',
    description: 'Layar loading sistem operasi berputar sangat lama sebelum masuk ke desktop.',
    category_ids: ['boot_sistem', 'performa'],
  },
  {
    id: 'G14',
    label: 'Menu atau ikon Wi-Fi tidak terdeteksi sama sekali di sistem',
    description: 'Pengaturan Wi-Fi hilang dari bilah status atau tidak muncul di Network Settings.',
    category_ids: ['jaringan'],
  },
  {
    id: 'G15',
    label:
      'Adapter Wi-Fi bertanda seru kuning atau tidak muncul di Device Manager / daftar perangkat',
    description: 'Sistem operasi gagal mengenali modul nirkabel atau driver jaringan mengalami gangguan.',
    category_ids: ['jaringan'],
  },
  {
    id: 'G16',
    label: 'Perangkat lain (seperti ponsel) bisa terhubung ke jaringan, tetapi komputer ini gagal',
    description: 'Router atau hotspot berfungsi normal untuk perangkat lain di ruangan yang sama.',
    category_ids: ['jaringan'],
  },
  {
    id: 'G17',
    label: 'Layar membeku (freeze) total sehingga kursor mouse dan keyboard tidak merespons',
    description:
      'Tampilan berhenti diam dan kombinasi tombol seperti Ctrl+Alt+Del tidak bereaksi.',
    category_ids: ['boot_sistem', 'perangkat_lunak'],
  },
  {
    id: 'G18',
    label:
      'Komputer harus dimatikan paksa dengan menahan tombol power agar bisa dipakai kembali',
    description: 'Satu-satunya cara keluar dari kondisi macet adalah melakukan hard reset fisik.',
    category_ids: ['boot_sistem'],
  },
  {
    id: 'G19',
    label: 'Muncul layar biru (Blue Screen / BSOD) atau layar panic disertai kode kesalahan',
    description:
      'Sistem tiba-tiba menampilkan layar peringatan crash sebelum melakukan restart otomatis.',
    category_ids: ['boot_sistem', 'tampilan_audio'],
  },
  {
    id: 'G20',
    label: 'Masalah muncul setelah pemasangan driver baru, pembaruan sistem, atau penambahan RAM',
    description:
      'Ketidakstabilan terjadi tepat setelah adanya perubahan perangkat lunak atau perangkat keras.',
    category_ids: ['boot_sistem', 'perangkat_lunak'],
  },
  {
    id: 'G21',
    label: 'Persentase baterai laptop turun sangat cepat atau melonjak turun drastis mendadak',
    description: 'Baterai habis dalam hitungan menit atau langsung mati di sisa 20% hingga 40%.',
    category_ids: ['suhu_daya'],
  },
  {
    id: 'G22',
    label: 'Laptop langsung mati seketika saat kabel charger dicabut',
    description: 'Perangkat hanya dapat menyala apabila adaptor listrik terus tersambung.',
    category_ids: ['suhu_daya'],
  },
  {
    id: 'G23',
    label: 'Layar berkedip (flickering) atau sempat gelap beberapa detik lalu menyala kembali',
    description:
      'Tampilan bergetar atau berkedip saat menggulir halaman maupun menjalankan grafis.',
    category_ids: ['tampilan_audio'],
  },
  {
    id: 'G24',
    label: 'Muncul garis aneh, titik warna, atau kotak acak (artefak) pada tampilan layar',
    description:
      'Distorsi visual tetap tampak di beberapa aplikasi dan bukan disebabkan oleh file gambar.',
    category_ids: ['tampilan_audio'],
  },
  {
    id: 'G25',
    label: 'Tidak ada suara yang keluar dari speaker internal maupun headphone',
    description:
      'Video atau musik terlihat berjalan normal tetapi tidak menghasilkan audio sama sekali.',
    category_ids: ['tampilan_audio'],
  },
  {
    id: 'G26',
    label: "Ikon suara bertanda silang merah atau muncul pesan 'No Audio Output Device is Installed'",
    description: 'Sistem operasi tidak mendeteksi perangkat keras audio yang aktif.',
    category_ids: ['tampilan_audio'],
  },
  {
    id: 'G27',
    label: 'Aplikasi tertentu sering menutup sendiri (force close) tanpa pesan yang jelas',
    description: 'Program langsung keluar ke desktop saat dibuka atau ketika memproses data.',
    category_ids: ['perangkat_lunak'],
  },
  {
    id: 'G28',
    label: 'Muncul pesan kesalahan berkas DLL hilang atau komponen sistem korup',
    description:
      'Jendela peringatan menyebut nama file sistem (.dll / library) yang tidak ditemukan.',
    category_ids: ['perangkat_lunak'],
  },
  {
    id: 'G29',
    label:
      "Kabel LAN terpasang tetapi status jaringan bertuliskan 'No Internet' atau 'Unidentified Network'",
    description:
      'Lampu port ethernet menyala namun koneksi tetap tidak dapat mengakses internet.',
    category_ids: ['jaringan'],
  },
  {
    id: 'G30',
    label: 'Koneksi tersambung namun situs web gagal dimuat dengan pesan kesalahan DNS',
    description:
      'Browser menampilkan pesan seperti DNS_PROBE_FINISHED atau alamat server tidak ditemukan.',
    category_ids: ['jaringan'],
  },
  // Fakta Telemetri Perangkat Keras
  {
    id: 'T01',
    label: 'Utilisasi CPU sangat tinggi (mencapai >= 85%)',
    description: 'Beban pemrosesan CPU berada pada tingkat kritis atau mendekati kapasitas maksimal.',
    category_ids: ['performa'],
  },
  {
    id: 'T02',
    label: 'Utilisasi CPU meningkat (>= 75%)',
    description: 'Prosesor bekerja cukup berat secara berkelanjutan.',
    category_ids: ['performa'],
  },
  {
    id: 'T04',
    label: 'Utilisasi RAM meningkat (>= 75%)',
    description: 'Memori fisik mulai padat dan mendekati ambang batas swap.',
    category_ids: ['performa'],
  },
  {
    id: 'T06',
    label: 'Kapasitas ruang penyimpanan terpakai >= 80%',
    description: 'Ruang bebas pada drive utama mulai menipis di bawah 20%.',
    category_ids: ['performa'],
  },
  {
    id: 'T08',
    label: 'Suhu GPU terukur tinggi (>= 85 derajat Celsius)',
    description: 'Sensor suhu kartu grafis melewati ambang batas beban termal aman.',
    category_ids: ['suhu_daya', 'tampilan_audio'],
  },
  {
    id: 'T09',
    label: 'Utilisasi GPU sangat tinggi (>= 90%)',
    description: 'Kartu grafis sedang memproses beban grafis atau komputasi maksimal.',
    category_ids: ['tampilan_audio', 'performa'],
  },
  {
    id: 'T10',
    label: 'Kesehatan baterai (Battery Health) terukur <= 60%',
    description:
      'Kapasitas pengisian penuh baterai sudah jauh menurun dibanding kapasitas desain pabrik.',
    category_ids: ['suhu_daya'],
  },
  {
    id: 'T11',
    label: 'Baterai berada di bawah 15% dalam kondisi tidak terhubung ke charger',
    description: 'Daya tersisa sangat rendah dan berisiko mati mendadak.',
    category_ids: ['suhu_daya'],
  },
  {
    id: 'T12',
    label: 'Status konektivitas jaringan terputus (disconnected)',
    description: 'Perangkat tidak memiliki koneksi jaringan aktif saat pemindaian dilakukan.',
    category_ids: ['jaringan'],
  },
  {
    id: 'T13',
    label: 'Frekuensi CPU terukur rendah (<= 1200 MHz) saat beban CPU tinggi',
    description:
      'Indikasi penurunan kecepatan clock (throttling) akibat panas atau pembatasan daya.',
    category_ids: ['suhu_daya', 'performa'],
  },
  {
    id: 'T14',
    label: 'Tidak ada adapter jaringan aktif yang terdeteksi pada sistem',
    description:
      'Antarmuka jaringan fisik maupun nirkabel berada dalam status nonaktif atau tidak ditemukan.',
    category_ids: ['jaringan'],
  },
];

export const SYMPTOM_MAP = new Map<string, SymptomDef>(
  SYMPTOMS.map((symptom) => [symptom.id, symptom]),
);

export const CATEGORY_MAP = new Map<string, CategoryDef>(
  CATEGORIES.map((category) => [category.id, category]),
);

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function checkFiniteRange(val: unknown, low: number, high: number): boolean {
  if (val === undefined || val === null) return true;
  if (typeof val !== 'number' || !Number.isFinite(val)) return false;
  return val >= low && val <= high;
}

export function validateTelemetryPayload(
  rawTelemetry: unknown,
): {ok: true; telemetry: TelemetrySnapshot} | {ok: false; message: string} {
  if (!isPlainObject(rawTelemetry)) {
    return {ok: false, message: 'Data telemetry tidak ditemukan atau harus berupa objek JSON.'};
  }

  for (const requiredSection of ['cpu', 'ram', 'storage', 'system'] as const) {
    if (!isPlainObject(rawTelemetry[requiredSection])) {
      return {
        ok: false,
        message: `Bagian telemetri '${requiredSection}' wajib berupa objek yang lengkap.`,
      };
    }
  }

  const cpu = rawTelemetry.cpu as Record<string, unknown>;
  const ram = rawTelemetry.ram as Record<string, unknown>;
  const storage = rawTelemetry.storage as Record<string, unknown>;
  const gpu = isPlainObject(rawTelemetry.gpu) ? rawTelemetry.gpu : null;
  const battery = isPlainObject(rawTelemetry.battery) ? rawTelemetry.battery : null;
  const network = isPlainObject(rawTelemetry.network) ? rawTelemetry.network : null;

  if (!checkFiniteRange(cpu.utilization_percent, 0, 100)) {
    return {ok: false, message: 'Nilai utilisasi CPU harus berada pada rentang 0 hingga 100%.'};
  }
  if (!checkFiniteRange(cpu.temperature_celsius, -50, 150)) {
    return {ok: false, message: 'Nilai suhu CPU tidak valid (rentang -50 hingga 150°C).'};
  }
  if (!checkFiniteRange(cpu.frequency_mhz, 0, 15000)) {
    return {ok: false, message: 'Nilai frekuensi CPU tidak valid.'};
  }
  if (!checkFiniteRange(ram.utilization_percent, 0, 100)) {
    return {ok: false, message: 'Nilai utilisasi RAM harus berada pada rentang 0 hingga 100%.'};
  }
  if (!checkFiniteRange(ram.total_gb, 0, 16384) || !checkFiniteRange(ram.used_gb, 0, 16384)) {
    return {ok: false, message: 'Nilai kapasitas RAM tidak valid.'};
  }
  if (!checkFiniteRange(storage.utilization_percent, 0, 100)) {
    return {
      ok: false,
      message: 'Nilai utilisasi penyimpanan harus berada pada rentang 0 hingga 100%.',
    };
  }
  if (
    !checkFiniteRange(storage.total_gb, 0, 1024 * 1024) ||
    !checkFiniteRange(storage.used_gb, 0, 1024 * 1024)
  ) {
    return {ok: false, message: 'Nilai kapasitas penyimpanan tidak valid.'};
  }

  if (gpu) {
    if (!checkFiniteRange(gpu.utilization_percent, 0, 100)) {
      return {ok: false, message: 'Nilai utilisasi GPU harus berada pada rentang 0 hingga 100%.'};
    }
    if (!checkFiniteRange(gpu.temperature_celsius, -50, 150)) {
      return {ok: false, message: 'Nilai suhu GPU tidak valid (rentang -50 hingga 150°C).'};
    }
  }

  if (battery) {
    if (!checkFiniteRange(battery.percent, 0, 100)) {
      return {ok: false, message: 'Nilai persentase baterai harus berada pada rentang 0 hingga 100%.'};
    }
    if (!checkFiniteRange(battery.health_percent, 0, 100)) {
      return {
        ok: false,
        message: 'Nilai kesehatan baterai harus berada pada rentang 0 hingga 100%.',
      };
    }
  }

  if (network) {
    if (!checkFiniteRange(network.upload_kbps, 0, 100_000_000)) {
      return {ok: false, message: 'Nilai kecepatan unggah jaringan tidak valid.'};
    }
    if (!checkFiniteRange(network.download_kbps, 0, 100_000_000)) {
      return {ok: false, message: 'Nilai kecepatan unduh jaringan tidak valid.'};
    }
  }

  return {ok: true, telemetry: rawTelemetry as TelemetrySnapshot};
}

function asNullableNumber(val: unknown): number | null {
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

export function extractFactsFromTelemetry(telemetry: TelemetrySnapshot): FactExtractionResult {
  const factIds: string[] = [];
  const evidence: EvidenceItem[] = [];
  const detectedFacts: DetectedFact[] = [];
  const unsupportedSensors: string[] = [];
  let measuredSensorCount = 0;

  const addFact = (
    factId: string,
    component: string,
    observed: string,
    threshold: string,
    severityHint: 'critical' | 'warning',
  ) => {
    if (!factIds.includes(factId)) {
      factIds.push(factId);
      const sym = SYMPTOM_MAP.get(factId);
      detectedFacts.push({
        fact_id: factId,
        label: sym?.label ?? factId,
        source: 'telemetry',
        component,
        observed,
        threshold,
        status: severityHint,
      });
    }
    evidence.push({
      fact_id: factId,
      component,
      observed,
      threshold,
      status: severityHint,
    });
  };

  const cpu = telemetry.cpu ?? {};
  const ram = telemetry.ram ?? {};
  const storage = telemetry.storage ?? {};
  const gpu = telemetry.gpu ?? {};
  const battery = telemetry.battery ?? {};
  const network = telemetry.network ?? {};

  const cpuUtil = asNullableNumber(cpu.utilization_percent);
  const cpuFreq = asNullableNumber(cpu.frequency_mhz);
  const cpuTemp = asNullableNumber(cpu.temperature_celsius);

  if (cpuUtil === null) {
    unsupportedSensors.push('Utilisasi CPU');
  } else {
    measuredSensorCount += 1;
    if (cpuUtil >= TELEMETRY_THRESHOLDS.cpu_high_pct) {
      addFact(
        'T01',
        'CPU',
        `Utilisasi CPU ${cpuUtil.toFixed(1)}%`,
        `>= ${TELEMETRY_THRESHOLDS.cpu_high_pct.toFixed(0)}%`,
        'critical',
      );
    } else if (cpuUtil >= TELEMETRY_THRESHOLDS.cpu_elevated_pct) {
      addFact(
        'T02',
        'CPU',
        `Utilisasi CPU ${cpuUtil.toFixed(1)}%`,
        `>= ${TELEMETRY_THRESHOLDS.cpu_elevated_pct.toFixed(0)}%`,
        'warning',
      );
    }

    if (
      cpuUtil >= TELEMETRY_THRESHOLDS.cpu_elevated_pct &&
      cpuFreq !== null &&
      cpuFreq <= TELEMETRY_THRESHOLDS.cpu_throttle_freq_mhz
    ) {
      addFact(
        'T13',
        'CPU',
        `Frekuensi CPU ${cpuFreq.toFixed(0)} MHz saat beban ${cpuUtil.toFixed(1)}%`,
        `<= ${TELEMETRY_THRESHOLDS.cpu_throttle_freq_mhz.toFixed(0)} MHz saat beban tinggi`,
        'warning',
      );
    }
  }

  if (cpuTemp === null) {
    unsupportedSensors.push('Suhu CPU');
  } else {
    measuredSensorCount += 1;
    if (cpuTemp >= TELEMETRY_THRESHOLDS.cpu_temp_high_c) {
      addFact(
        'G06',
        'Suhu CPU',
        `Suhu CPU ${cpuTemp.toFixed(1)}°C`,
        `>= ${TELEMETRY_THRESHOLDS.cpu_temp_high_c.toFixed(0)}°C`,
        'critical',
      );
    }
  }

  const ramUtil = asNullableNumber(ram.utilization_percent);
  if (ramUtil === null) {
    unsupportedSensors.push('Utilisasi RAM');
  } else {
    measuredSensorCount += 1;
    if (ramUtil >= TELEMETRY_THRESHOLDS.ram_high_pct) {
      addFact(
        'G02',
        'RAM',
        `Utilisasi RAM ${ramUtil.toFixed(1)}%`,
        `>= ${TELEMETRY_THRESHOLDS.ram_high_pct.toFixed(0)}%`,
        'critical',
      );
    } else if (ramUtil >= TELEMETRY_THRESHOLDS.ram_elevated_pct) {
      addFact(
        'T04',
        'RAM',
        `Utilisasi RAM ${ramUtil.toFixed(1)}%`,
        `>= ${TELEMETRY_THRESHOLDS.ram_elevated_pct.toFixed(0)}%`,
        'warning',
      );
    }
  }

  const storageUtil = asNullableNumber(storage.utilization_percent);
  if (storageUtil === null) {
    unsupportedSensors.push('Utilisasi Penyimpanan');
  } else {
    measuredSensorCount += 1;
    if (storageUtil >= TELEMETRY_THRESHOLDS.storage_critical_pct) {
      addFact(
        'G05',
        'Penyimpanan',
        `Kapasitas disk terpakai ${storageUtil.toFixed(1)}%`,
        `>= ${TELEMETRY_THRESHOLDS.storage_critical_pct.toFixed(0)}%`,
        'critical',
      );
      addFact(
        'T06',
        'Penyimpanan',
        `Kapasitas disk terpakai ${storageUtil.toFixed(1)}%`,
        `>= ${TELEMETRY_THRESHOLDS.storage_warning_pct.toFixed(0)}%`,
        'warning',
      );
    } else if (storageUtil >= TELEMETRY_THRESHOLDS.storage_warning_pct) {
      addFact(
        'T06',
        'Penyimpanan',
        `Kapasitas disk terpakai ${storageUtil.toFixed(1)}%`,
        `>= ${TELEMETRY_THRESHOLDS.storage_warning_pct.toFixed(0)}%`,
        'warning',
      );
    }
  }

  const gpuTemp = asNullableNumber(gpu.temperature_celsius);
  const gpuUtil = asNullableNumber(gpu.utilization_percent);
  if (gpuTemp === null) {
    unsupportedSensors.push('Suhu GPU');
  } else {
    measuredSensorCount += 1;
    if (gpuTemp >= TELEMETRY_THRESHOLDS.gpu_temp_high_c) {
      addFact(
        'T08',
        'GPU',
        `Suhu GPU ${gpuTemp.toFixed(1)}°C`,
        `>= ${TELEMETRY_THRESHOLDS.gpu_temp_high_c.toFixed(0)}°C`,
        'critical',
      );
    }
  }

  if (gpuUtil === null) {
    unsupportedSensors.push('Utilisasi GPU');
  } else {
    measuredSensorCount += 1;
    if (gpuUtil >= TELEMETRY_THRESHOLDS.gpu_util_high_pct) {
      addFact(
        'T09',
        'GPU',
        `Utilisasi GPU ${gpuUtil.toFixed(1)}%`,
        `>= ${TELEMETRY_THRESHOLDS.gpu_util_high_pct.toFixed(0)}%`,
        'warning',
      );
    }
  }

  const batPresent = Boolean(battery.present);
  if (!batPresent) {
    unsupportedSensors.push('Baterai (tidak terdeteksi / PC desktop)');
  } else {
    const batHealth = asNullableNumber(battery.health_percent);
    const batPct = asNullableNumber(battery.percent);
    const batCharging = typeof battery.charging === 'boolean' ? battery.charging : null;

    if (batHealth === null) {
      unsupportedSensors.push('Kesehatan Baterai (Battery Health)');
    } else {
      measuredSensorCount += 1;
      if (batHealth <= TELEMETRY_THRESHOLDS.battery_health_low_pct) {
        addFact(
          'T10',
          'Baterai',
          `Kesehatan baterai ${batHealth.toFixed(1)}%`,
          `<= ${TELEMETRY_THRESHOLDS.battery_health_low_pct.toFixed(0)}%`,
          'warning',
        );
      }
    }

    if (batPct !== null) {
      measuredSensorCount += 1;
      if (batCharging === false && batPct <= TELEMETRY_THRESHOLDS.battery_critical_pct) {
        addFact(
          'T11',
          'Baterai',
          `Daya baterai ${batPct.toFixed(1)}% tanpa charger`,
          `<= ${TELEMETRY_THRESHOLDS.battery_critical_pct.toFixed(0)}% (tidak mengisi)`,
          'critical',
        );
      }
    }
  }

  if (typeof network.connected === 'boolean') {
    measuredSensorCount += 1;
    if (network.connected === false) {
      addFact(
        'T12',
        'Jaringan',
        'Koneksi jaringan berstatus terputus',
        'connected == false',
        'warning',
      );
      if (!network.active_adapter) {
        addFact(
          'T14',
          'Jaringan',
          'Tidak ada adapter jaringan aktif',
          'active_adapter == null',
          'warning',
        );
      }
    }
  } else {
    unsupportedSensors.push('Status Koneksi Jaringan');
  }

  return {
    fact_ids: factIds,
    evidence,
    detected_facts: detectedFacts,
    unsupported_sensors: unsupportedSensors,
    measured_sensor_count: measuredSensorCount,
  };
}
