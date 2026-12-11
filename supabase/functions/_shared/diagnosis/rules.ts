import type {RuleDef} from './types.ts';

export const RULES: readonly RuleDef[] = [
  {
    id: 'R01',
    title: 'Penggunaan Memori (RAM) Berlebihan',
    category_id: 'performa',
    conditions: ['G01', 'G02', 'G03'],
    conclusion:
      'Kapasitas RAM fisik terbebani oleh terlalu banyak proses aktif dan aplikasi startup.',
    explanation:
      'Kombinasi respons sistem yang lambat, pemakaian RAM tinggi di atas 85%, dan banyaknya program latar belakang menunjukkan sistem kehabisan ruang memori cepat sehingga terpaksa memakai swap/pagefile pada disk.',
    solutions: [
      'Buka pengelola tugas (Task Manager di Windows atau Activity Monitor di macOS) untuk melihat aplikasi pemakan RAM terbesar, lalu tutup aplikasi yang tidak sedang digunakan.',
      'Nonaktifkan aplikasi yang tidak penting dari daftar Startup agar tidak otomatis berjalan saat komputer dinyalakan.',
      'Kurangi jumlah tab browser yang terbuka bersamaan atau aktifkan fitur penghemat memori (Memory Saver) di browser.',
      'Jika penggunaan harian memang membutuhkan aplikasi berat dan RAM saat ini 4 GB atau 8 GB, pertimbangkan penambahan kapasitas RAM.',
    ],
    severity: 'sedang',
    derived_fact: 'F_RAM_OVERLOAD',
  },
  {
    id: 'R02',
    title: 'Overheating dan Sistem Pendinginan Terhambat',
    category_id: 'suhu_daya',
    conditions: ['G06', 'G07', 'G08', 'G09'],
    conclusion:
      'Suhu prosesor atau kartu grafis melewati batas aman (overheating) akibat sirkulasi udara terhambat atau pasta termal mengering.',
    explanation:
      'Panas ekstrem disertai putaran kipas maksimal, penurunan performa setelah beberapa menit (thermal throttling), dan mati mendadak merupakan mekanisme proteksi perangkat keras agar komponen tidak rusak karena panas.',
    solutions: [
      'Segera gunakan laptop di permukaan datar dan keras (seperti meja). Hindari kasur, bantal, atau karpet yang menutup lubang ventilasi udara.',
      'Periksa ventilasi kipas dari penumpukan debu dan bersihkan secara hati-hati menggunakan semprotan udara (compressed air).',
      'Pantau suhu CPU menggunakan alat bantu diagnosis resmi seperti HWiNFO (Windows) atau lm-sensors (Linux).',
      'Jika suhu tetap di atas 90 derajat Celsius pada beban ringan, bawa ke teknisi tepercaya untuk pembersihan internal dan penggantian pasta termal (thermal paste).',
    ],
    severity: 'tinggi',
    derived_fact: 'F_THERMAL_THROTTLING',
  },
  {
    id: 'R03',
    title: 'Kegagalan Booting Sistem Operasi atau Media Penyimpanan',
    category_id: 'boot_sistem',
    conditions: ['G10', 'G11', 'G12'],
    conclusion:
      'Sistem gagal memuat bootloader atau mengalami kegagalan deteksi perangkat keras awal (POST / Storage).',
    explanation:
      "Kondisi tidak bisa masuk ke sistem operasi, muncul pesan 'No Bootable Device', atau layar gelap dengan indikator menyala menandakan firmware tidak menemukan partisi booting atau terjadi masalah pada RAM/storage.",
    solutions: [
      'Cabut seluruh perangkat USB eksternal (flashdisk, hard disk eksternal, pembaca kartu) lalu nyalakan ulang komputer untuk memastikan sistem tidak salah mencoba boot dari USB.',
      'Masuk ke menu BIOS/UEFI saat menyalakan komputer (biasanya tombol F2, F10, Del, atau Esc) dan periksa apakah SSD/HDD utama masih terdeteksi di daftar perangkat penyimpanan.',
      'Periksa urutan prioritas boot (Boot Order) di BIOS/UEFI dan pastikan drive sistem operasi berada di urutan pertama.',
      'Jika SSD/HDD tidak terdeteksi di BIOS atau terdengar bunyi beep berulang, hentikan pemaksaan restart dan lakukan pemeriksaan fisik konektor storage/RAM oleh teknisi.',
    ],
    severity: 'tinggi',
    derived_fact: 'F_BOOT_FAILURE',
  },
  {
    id: 'R04',
    title: 'Gangguan Driver atau Modul Adapter Wi-Fi',
    category_id: 'jaringan',
    conditions: ['G14', 'G15', 'G16'],
    conclusion:
      'Adapter Wi-Fi mengalami gangguan driver, dinonaktifkan oleh sistem, atau mengalami kegagalan modul nirkabel.',
    explanation:
      'Hilangnya menu Wi-Fi dan tanda peringatan pada adapter jaringan sementara perangkat lain bisa terhubung membuktikan masalah ada pada perangkat lunak driver atau kartu Wi-Fi di komputer pengguna, bukan pada router.',
    solutions: [
      'Pastikan tombol fisik Wi-Fi atau kombinasi tombol Fn + ikon pesawat (Airplane Mode) tidak aktif secara tidak sengaja.',
      'Di Windows, buka Device Manager -> Network adapters, klik kanan adapter Wi-Fi, pilih Enable device jika nonaktif, atau pilih Uninstall device (tanpa menghapus file driver jika diminta) lalu Restart komputer.',
      'Jalankan fitur Network Reset di pengaturan jaringan sistem operasi untuk memulihkan konfigurasi adapter ke setelan awal.',
      'Unduh driver Wi-Fi resmi terbaru dari situs produsen laptop/motherboard menggunakan ponsel atau kabel LAN, lalu pasang ulang.',
    ],
    severity: 'sedang',
    derived_fact: 'F_WIFI_ADAPTER_FAULT',
  },
  {
    id: 'R05',
    title: 'Sistem Sering Mengalami Freeze atau Hang Total',
    category_id: 'boot_sistem',
    conditions: ['G17', 'G18', 'G04'],
    conclusion:
      'Sistem operasi mengalami kebuntuan akses disk atau konflik proses kritis yang membuat antarmuka membeku total.',
    explanation:
      'Kursor dan keyboard yang tidak merespons hingga memerlukan hard reset, disertai beban disk 100%, sering terjadi ketika drive penyimpanan melambat parah, terdapat bad sector, atau proses latar belakang macet.',
    solutions: [
      'Catat kapan freeze terjadi (apakah saat membuka aplikasi tertentu atau secara acak) untuk membantu pelacakan.',
      'Periksa kesehatan SSD/HDD menggunakan alat SMART seperti CrystalDiskInfo (Windows) atau smartmontools (Linux).',
      'Pastikan ruang kosong drive sistem minimal 15% hingga 20% dan periksa pembaruan sistem operasi yang tertunda.',
      "Jalankan pemeriksaan integritas sistem (pada Windows melalui Command Prompt Admin: 'sfc /scannow') untuk memperbaiki berkas sistem yang rusak.",
    ],
    severity: 'tinggi',
    derived_fact: 'F_SYSTEM_FREEZE',
  },
  {
    id: 'R06',
    title: 'Blue Screen (BSOD) atau Kernel Panic Pasca Perubahan Sistem',
    category_id: 'boot_sistem',
    conditions: ['G19', 'G20', 'G02'],
    conclusion:
      'Terjadi crash tingkat kernel akibat driver tidak kompatibel atau modul memori (RAM) bermasalah.',
    explanation:
      'Layar biru (BSOD) atau kernel panic yang muncul setelah perubahan driver, pembaruan sistem, atau pemasangan RAM menunjukkan instruksi perangkat keras atau memori gagal diproses dengan aman oleh kernel.',
    solutions: [
      'Catat kode error pada layar biru (misalnya MEMORY_MANAGEMENT, IRQL_NOT_LESS_OR_EQUAL, atau CRITICAL_PROCESS_DIED).',
      'Jika masalah muncul tepat setelah memasang driver baru atau update, masuk ke Safe Mode lalu lakukan Roll Back Driver atau Uninstall pembaruan terakhir.',
      'Jalankan Windows Memory Diagnostic (atau MemTest86) untuk menguji apakah modul RAM mengalami kerusakan fisik.',
      'Pastikan keping RAM terpasang rapat dan sesuai spesifikasi frekuensi yang didukung motherboard.',
    ],
    severity: 'tinggi',
    derived_fact: 'F_KERNEL_CRASH',
  },
  {
    id: 'R07',
    title: 'Ruang Penyimpanan Penuh dan Penurunan Performa Disk',
    category_id: 'performa',
    conditions: ['G01', 'G04', 'G05', 'G13'],
    conclusion:
      'Performa baca/tulis disk melambat karena kapasitas drive sistem hampir penuh atau drive masih menggunakan HDD mekanis yang padat.',
    explanation:
      'Ruang kosong di bawah 10% membuat sistem operasi kesulitan membuat file sementara dan cache, yang berakibat pada booting lebih dari 3 menit, beban disk 100%, dan kelambatan umum.',
    solutions: [
      'Bersihkan berkas sementara dan folder Sampah (Recycle Bin / Trash) serta hapus berkas instalasi lama di folder Downloads.',
      'Pindahkan dokumen besar, foto, dan video ke partisi lain atau media penyimpanan eksternal agar ruang kosong drive utama minimal 15% hingga 20%.',
      'Hapus aplikasi berukuran besar yang sudah tidak pernah digunakan melalui menu Apps & Features / Applications.',
      'Jika komputer masih memakai HDD mekanis untuk sistem operasi modern, pertimbangkan migrasi sistem ke SSD agar waktu booting dan respon aplikasi meningkat signifikan.',
    ],
    severity: 'sedang',
    derived_fact: 'F_STORAGE_BOTTLENECK',
  },
  {
    id: 'R08',
    title: 'Degradasi Baterai atau Gangguan Jalur Daya',
    category_id: 'suhu_daya',
    conditions: ['G21', 'G22'],
    conclusion:
      'Sel baterai mengalami penurunan kapasitas (wear level tinggi) atau tidak lagi mampu menyuplai arus stabil tanpa charger.',
    explanation:
      'Persentase baterai yang melompat turun mendadak dan laptop yang langsung mati saat charger dicabut merupakan tanda langsung sel baterai sudah melewati usia pakai optimalnya.',
    solutions: [
      "Hasilkan laporan kondisi baterai (pada Windows jalankan 'powercfg /batteryreport' di terminal) untuk membandingkan Design Capacity dengan Full Charge Capacity.",
      'Periksa apakah casing area baterai terlihat menggelembung. Jika menggelembung, segera hentikan pemakaian baterai dan ganti demi keselamatan.',
      'Pastikan adaptor charger dan kabel daya yang digunakan adalah unit resmi dengan watt yang sesuai spesifikasi laptop.',
      'Ganti baterai dengan unit suku cadang resmi apabila Full Charge Capacity sudah berada di bawah 50% dari kapasitas awal.',
    ],
    severity: 'sedang',
    derived_fact: 'F_BATTERY_DEGRADED',
  },
  {
    id: 'R09',
    title: 'Gangguan Driver Grafis atau Kartu Video (GPU)',
    category_id: 'tampilan_audio',
    conditions: ['G23', 'G24'],
    conclusion:
      'Terjadi ketidakstabilan pada driver GPU, kabel display, atau komponen memori grafis.',
    explanation:
      'Layar berkedip disertai munculnya artefak garis atau kotak warna acak menandakan pemrosesan gambar di GPU atau jalur sinyal layar tidak sinkron dengan benar.',
    solutions: [
      'Perbarui atau pasang ulang driver kartu grafis secara bersih (clean install) menggunakan paket driver resmi dari Intel, AMD, atau NVIDIA.',
      'Untuk komputer desktop (PC), periksa kekencangan kabel HDMI atau DisplayPort di kedua ujung (monitor dan kartu grafis), serta uji dengan kabel lain.',
      'Periksa suhu GPU saat layar mulai berkedip untuk memastikan bukan disebabkan oleh overheating komponen grafis.',
      'Jika artefak visual tetap muncul bahkan di layar BIOS/UEFI, kemungkinan terjadi gangguan perangkat keras pada modul GPU atau panel layar.',
    ],
    severity: 'tinggi',
    derived_fact: 'F_GPU_DISPLAY_FAULT',
  },
  {
    id: 'R10',
    title: 'Kegagalan Output Perangkat Audio Sistem',
    category_id: 'tampilan_audio',
    conditions: ['G25', 'G26'],
    conclusion:
      'Layanan audio sistem terhenti, perangkat output default salah pilih, atau driver audio mengalami gangguan.',
    explanation:
      'Tidak keluarnya suara yang disertai tanda silang pada ikon audio menandakan sistem operasi tidak memiliki jalur output audio yang aktif atau drivernya gagal dimuat.',
    solutions: [
      'Klik ikon speaker atau buka Sound Settings untuk memastikan perangkat output yang dipilih benar (misalnya Speakers, bukan monitor atau perangkat Bluetooth yang tidak terhubung).',
      'Jalankan pemecah masalah audio bawaan sistem operasi (Audio Troubleshooter di Windows).',
      'Buka Device Manager -> Sound, video and game controllers, lalu perbarui atau aktifkan ulang driver audio (seperti Realtek Audio).',
      'Pastikan layanan Windows Audio berjalan pada jendela Services (services.msc).',
    ],
    severity: 'rendah',
    derived_fact: 'F_AUDIO_OUTPUT_FAULT',
  },
  {
    id: 'R11',
    title: 'Kerusakan Berkas Sistem atau Konflik Pustaka Aplikasi',
    category_id: 'perangkat_lunak',
    conditions: ['G27', 'G28'],
    conclusion:
      'Aplikasi gagal menemukan pustaka pendukung (.dll / runtime) yang dibutuhkan atau terdapat file sistem yang korup.',
    explanation:
      'Aplikasi yang tiba-tiba tertutup disertai pesan kesalahan berkas DLL atau dependensi hilang menunjukkan instalasi program tidak lengkap atau komponen runtime sistem mengalami kerusakan.',
    solutions: [
      'Catat nama berkas yang disebut pada pesan kesalahan (misalnya VCRUNTIME140.dll atau MSVCP140.dll).',
      'Pasang ulang paket runtime resmi yang relevan (seperti Microsoft Visual C++ Redistributable versi terbaru dari situs resmi Microsoft).',
      'Lakukan perbaikan instalasi (Repair) atau pasang ulang aplikasi yang sering mengalami force close dari sumber resmi.',
      'Jalankan pemeriksaan integritas berkas sistem operasi (sfc /scannow) apabila kesalahan terjadi pada banyak aplikasi sekaligus.',
    ],
    severity: 'sedang',
    derived_fact: 'F_APP_CORRUPTION',
  },
  {
    id: 'R12',
    title: 'Gangguan Konfigurasi IP Ethernet atau Resolusi DNS',
    category_id: 'jaringan',
    conditions: ['G29', 'G30', 'G16'],
    conclusion:
      'Koneksi fisik jaringan terhubung tetapi pemberian alamat IP (DHCP) atau penerjemahan alamat DNS bermasalah.',
    explanation:
      "Status 'Unidentified Network' dan pesan error DNS saat perangkat lain bisa mengakses internet menunjukkan konflik alamat IP lokal atau server DNS pada komputer tidak merespons.",
    solutions: [
      'Lepas lalu pasang kembali kabel LAN hingga terdengar bunyi klik pengunci, atau uji port lain pada router/switch.',
      "Lakukan pembaruan IP dan bersihkan cache DNS melalui terminal (di Windows jalankan 'ipconfig /flushdns', lalu 'ipconfig /release' dan 'ipconfig /renew').",
      "Periksa pengaturan IPv4 di Network Adapter dan pastikan disetel ke 'Obtain an IP address automatically' kecuali jaringan kantor memang mewajibkan IP statis.",
      'Uji penggantian DNS ke server DNS publik tepercaya seperti 1.1.1.1 atau 8.8.8.8 pada pengaturan adapter jaringan.',
    ],
    severity: 'sedang',
    derived_fact: 'F_NETWORK_DNS_FAULT',
  },
  {
    id: 'R13',
    title: 'Beban CPU dan Memori (RAM) Tinggi Secara Bersamaan',
    category_id: 'performa',
    conditions: ['T01', 'G02'],
    conclusion:
      'Prosesor dan memori fisik sama-sama mengalami kejenuhan beban oleh proses aktif yang berjalan bersamaan.',
    explanation:
      'Kombinasi utilisasi CPU >= 85% dan RAM >= 85% menandakan perangkat tidak hanya kehabisan memori cepat, tetapi juga mengalami antrean eksekusi instruksi tinggi yang memicu kelambatan menyeluruh.',
    solutions: [
      'Periksa proses dengan konsumsi CPU dan memori terbesar menggunakan Task Manager / Resource Monitor (Windows) atau htop (Linux).',
      'Tutup aplikasi berat yang berjalan bersamaan (misalnya browser dengan puluhan tab, editor video, atau mesin virtual) secara bertahap.',
      'Tinjau daftar aplikasi Startup yang otomatis berjalan dan nonaktifkan utilitas latar belakang yang tidak diperlukan.',
      'Lakukan pemindaian sistem dengan antivirus bawaan (Windows Security) apabila terdapat proses asing yang terus memakan CPU tinggi.',
    ],
    severity: 'tinggi',
    derived_fact: 'F_RESOURCE_CONTENTION',
  },
  {
    id: 'R14',
    title: 'Kapasitas Penyimpanan Kritis dan Tekanan Memori',
    category_id: 'performa',
    conditions: ['G05', 'T04'],
    conclusion:
      'Ruang disk utama hampir habis (< 10% tersisa) sementara penggunaan RAM meningkat (>= 75%), sehingga membatasi ruang file swap sistem.',
    explanation:
      'Ketika kapasitas penyimpanan terpakai >= 90% dan penggunaan RAM >= 75%, sistem operasi tidak memiliki ruang memadai untuk pagefile/swap serta berkas sementara, sehingga respons sistem menurun tajam.',
    solutions: [
      'Tinjau penggunaan ruang penyimpanan pada drive utama (Local Disk C: atau partisi root) melalui Storage Settings.',
      'Hapus berkas sementara (Temp), isi Recycle Bin/Trash, dan berkas installer lama secara manual.',
      'Pindahkan dokumen, foto, dan arsip video berukuran besar ke penyimpanan eksternal atau partisi lain.',
      'Sisakan ruang kosong minimal 15% hingga 20% dari total kapasitas drive agar sistem operasi dan memori virtual bekerja stabil.',
    ],
    severity: 'tinggi',
    derived_fact: 'F_STORAGE_MEMORY_PRESSURE',
  },
  {
    id: 'R15',
    title: 'Indikasi Thermal Throttling pada Prosesor',
    category_id: 'suhu_daya',
    conditions: ['G06', 'T13'],
    conclusion:
      'Prosesor menurunkan frekuensi kerja (throttling) karena suhu melampaui batas aman (>= 85 derajat Celsius).',
    explanation:
      'Terdeteksinya suhu tinggi bersamaan dengan penurunan frekuensi clock di bawah 1200 MHz saat beban tinggi menunjukkan mekanisme proteksi termal aktif untuk mencegah kerusakan perangkat keras.',
    solutions: [
      'Pastikan laptop diletakkan di permukaan datar dan keras agar saluran udara masuk dan keluar tidak tertutup.',
      'Periksa dan bersihkan debu pada kisi ventilasi serta bilah kipas pendingin menggunakan udara bertekanan.',
      'Pantau suhu inti prosesor dengan HWiNFO (Windows) atau lm-sensors (Linux) selama beberapa menit.',
      'Jika suhu tetap tinggi saat beban ringan, jadwalkan pembersihan internal dan penggantian thermal paste oleh teknisi.',
    ],
    severity: 'tinggi',
    derived_fact: 'F_CPU_THERMAL_THROTTLING',
  },
  {
    id: 'R16',
    title: 'Beban Termal Ganda pada CPU dan Kartu Grafis (GPU)',
    category_id: 'suhu_daya',
    conditions: ['G06', 'T08', 'T09'],
    conclusion:
      'Sirkulasi pendinginan sistem tidak mampu membuang panas gabungan dari beban berat CPU dan GPU.',
    explanation:
      'Suhu CPU dan GPU sama-sama >= 85 derajat Celsius disertai beban GPU >= 90% menunjukkan sistem pendingin bekerja di batas kapasitasnya.',
    solutions: [
      'Kurangi beban grafis sementara (turunkan resolusi atau batas frame rate aplikasi 3D/render).',
      'Gunakan cooling pad atau tinggikan bagian belakang laptop untuk memperbaiki aliran udara di bawah sasis.',
      'Periksa apakah seluruh kipas pendingin berputar normal dan bebas dari hambatan debu.',
    ],
    severity: 'tinggi',
    derived_fact: 'F_DUAL_THERMAL_LOAD',
  },
  {
    id: 'R17',
    title: 'Ruang Penyimpanan Utama Mendekati Batas Penuh',
    category_id: 'performa',
    conditions: ['G05', 'T06'],
    conclusion:
      'Kapasitas penyimpanan utama terpakai >= 90% (tersisa <= 10%), yang berisiko menggagalkan pembaruan sistem dan memperlambat operasi tulis disk.',
    explanation:
      'Ambang batas peringatan (>= 80%) dan kritis (>= 90%) sama-sama terlampaui pada partisi sistem utama.',
    solutions: [
      'Periksa folder berkapasitas besar (Downloads, dokumen proyek, cache aplikasi) sebelum menghapus berkas.',
      'Jalankan Disk Cleanup / Storage Sense bawaan sistem operasi untuk membersihkan cache sistem dengan aman.',
      'Tinjau daftar aplikasi terpasang dan hapus perangkat lunak besar yang tidak lagi dibutuhkan.',
    ],
    severity: 'sedang',
    derived_fact: 'F_CRITICAL_DISK_USAGE',
  },
  {
    id: 'R18',
    title: 'Degradasi Kesehatan Baterai dan Kondisi Daya Rendah',
    category_id: 'suhu_daya',
    conditions: ['T10', 'T11'],
    conclusion:
      'Kapasitas penuh baterai terukur menurun (<= 60% kapasitas awal) dan saat ini berada pada level daya kritis tanpa pengisian.',
    explanation:
      'Kombinasi Battery Health <= 60% dan persentase daya di bawah 15% saat tidak diisi memperbesar risiko perangkat mati mendadak.',
    solutions: [
      'Segera sambungkan adaptor charger resmi untuk mencegah kehilangan data akibat shutdown mendadak.',
      'Periksa laporan detail baterai (powercfg /batteryreport di Windows) untuk memastikan tingkat keausan sel.',
      'Pertimbangkan penggantian unit baterai dengan suku cadang resmi apabila daya tahan sudah sangat singkat.',
    ],
    severity: 'sedang',
    derived_fact: 'F_BATTERY_HEALTH_LOW',
  },
  {
    id: 'R19',
    title: 'Konektivitas Jaringan Terputus dan Tidak Ada Adapter Aktif',
    category_id: 'jaringan',
    conditions: ['T12', 'T14'],
    conclusion:
      'Tidak ada antarmuka jaringan (Wi-Fi maupun Ethernet) yang terdeteksi aktif untuk menyambungkan perangkat ke jaringan.',
    explanation:
      'Status jaringan terputus bersamaan dengan tidak adanya adapter aktif menunjukkan fitur jaringan dalam kondisi nonaktif, Airplane Mode aktif, atau driver adapter mengalami kendala.',
    solutions: [
      'Periksa apakah Airplane Mode aktif atau sakelar fisik Wi-Fi pada laptop dalam posisi mati.',
      'Pastikan kabel LAN terpasang dengan baik jika menggunakan koneksi kabel, atau aktifkan kembali adapter di Network Connections / Device Manager.',
      'Lakukan pemindaian ulang driver jaringan apabila adapter bertanda peringatan.',
    ],
    severity: 'sedang',
    derived_fact: 'F_NO_ACTIVE_NETWORK',
  },
];
