import type {HardwareSnapshot, SensorStatus} from '../types/fixit';

interface HardwareTelemetryGridProps {
  deviceName: string;
  telemetry: HardwareSnapshot | null | undefined;
  telemetryAt?: string | null;
  effectiveOnline: boolean;
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return 'Belum tersedia';
  try {
    return new Intl.DateTimeFormat('id-ID', {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

function statusTextClass(status: SensorStatus): string {
  switch (status) {
    case 'critical':
      return 'text-[#FB7185]';
    case 'warning':
      return 'text-[#FBBF24]';
    case 'normal':
      return 'text-[#34D399]';
    default:
      return 'text-[#94A3B8]';
  }
}

function statusLabelId(status: SensorStatus): string {
  switch (status) {
    case 'critical':
      return 'Kritis';
    case 'warning':
      return 'Peringatan';
    case 'normal':
      return 'Normal';
    case 'unsupported':
      return 'Tidak Didukung';
    default:
      return 'Tidak Terbaca';
  }
}

export function HardwareTelemetryGrid({
  deviceName,
  telemetry,
  telemetryAt,
  effectiveOnline,
}: HardwareTelemetryGridProps) {
  if (!telemetry) {
    return (
      <div className="rounded-lg border border-[#263859] bg-[#0A1120] p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-bold text-[#F8FAFC]">
            Telemetri Perangkat Keras · {deviceName}
          </h3>
          <span className="font-mono-tabular text-xs text-[#94A3B8]">
            Menunggu snapshot sensor dari Agent
          </span>
        </div>
        <p className="mt-2 text-xs text-[#94A3B8]">
          Telemetri CPU, RAM, Disk, Baterai, Jaringan, dan Suhu akan tampil otomatis begitu{' '}
          <code className="font-mono-tabular text-[#22D3EE]">FixIt-Diagnostic-Agent.exe</code>{' '}
          mengirim heartbeat atau menyelesaikan diagnosis pertama.
        </p>
      </div>
    );
  }

  const cpu = telemetry.cpu;
  const ram = telemetry.ram;
  const storage = telemetry.storage;
  const gpu = telemetry.gpu;
  const battery = telemetry.battery;
  const network = telemetry.network;

  return (
    <div className="space-y-3 rounded-lg border border-[#263859] bg-[#0A1120] p-4">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#263859] pb-3">
        <div>
          <h3 className="text-sm font-bold text-[#F8FAFC]">
            Telemetri Perangkat Keras · {deviceName}
          </h3>
          <p className="mt-0.5 font-mono-tabular text-xs text-[#94A3B8]">
            {telemetry.system.os_name} · {telemetry.system.architecture} · Pembaruan:{' '}
            {formatDateTime(telemetryAt ?? telemetry.collected_at)}
          </p>
        </div>
        <span
          className={`font-mono-tabular text-xs font-semibold ${
            effectiveOnline ? 'text-[#34D399]' : 'text-[#FBBF24]'
          }`}
        >
          {effectiveOnline ? 'Sensor Aktif (Online)' : 'Snapshot Terakhir (Agent Offline)'}
        </span>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {/* CPU */}
        <div className="rounded-lg border border-[#263859] bg-[#111C33] p-3.5">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-[#E2E8F0]">Prosesor (CPU)</span>
            <span className={`font-mono-tabular font-semibold ${statusTextClass(cpu.status)}`}>
              {statusLabelId(cpu.status)}
            </span>
          </div>
          <p className="mt-1.5 font-mono-tabular text-xl font-bold text-[#F8FAFC]">
            {cpu.utilization_percent !== null ? `${cpu.utilization_percent.toFixed(1)}%` : '—'}
          </p>
          <p className="mt-1 truncate text-xs text-[#94A3B8]">
            {cpu.processor_name ?? 'Prosesor tidak terdeteksi'}
          </p>
          <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 font-mono-tabular text-[11px] text-[#CBD5E1]">
            <span>
              Freq: {cpu.frequency_mhz !== null ? `${Math.round(cpu.frequency_mhz)} MHz` : '—'}
            </span>
            <span>
              Suhu:{' '}
              {cpu.temperature_celsius !== null
                ? `${cpu.temperature_celsius.toFixed(1)} °C`
                : 'Sensor tidak tersedia'}
            </span>
          </div>
        </div>

        {/* RAM */}
        <div className="rounded-lg border border-[#263859] bg-[#111C33] p-3.5">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-[#E2E8F0]">Memori (RAM)</span>
            <span className={`font-mono-tabular font-semibold ${statusTextClass(ram.status)}`}>
              {statusLabelId(ram.status)}
            </span>
          </div>
          <p className="mt-1.5 font-mono-tabular text-xl font-bold text-[#F8FAFC]">
            {ram.utilization_percent !== null ? `${ram.utilization_percent.toFixed(1)}%` : '—'}
          </p>
          <p className="mt-1 font-mono-tabular text-xs text-[#CBD5E1]">
            {ram.used_gb !== null && ram.total_gb !== null
              ? `${ram.used_gb.toFixed(1)} / ${ram.total_gb.toFixed(1)} GB terpakai`
              : 'Kapasitas RAM tidak terbaca'}
          </p>
          <p className="mt-1 font-mono-tabular text-[11px] text-[#94A3B8]">
            Tersedia: {ram.available_gb !== null ? `${ram.available_gb.toFixed(1)} GB` : '—'}
          </p>
        </div>

        {/* Storage */}
        <div className="rounded-lg border border-[#263859] bg-[#111C33] p-3.5">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-[#E2E8F0]">
              Penyimpanan ({storage.mount_point})
            </span>
            <span className={`font-mono-tabular font-semibold ${statusTextClass(storage.status)}`}>
              {statusLabelId(storage.status)}
            </span>
          </div>
          <p className="mt-1.5 font-mono-tabular text-xl font-bold text-[#F8FAFC]">
            {storage.utilization_percent !== null
              ? `${storage.utilization_percent.toFixed(1)}%`
              : '—'}
          </p>
          <p className="mt-1 font-mono-tabular text-xs text-[#CBD5E1]">
            {storage.used_gb !== null && storage.total_gb !== null
              ? `${storage.used_gb.toFixed(0)} / ${storage.total_gb.toFixed(0)} GB terpakai`
              : 'Kapasitas disk tidak terbaca'}
          </p>
          <p className="mt-1 truncate font-mono-tabular text-[11px] text-[#94A3B8]">
            Sisa: {storage.available_gb !== null ? `${storage.available_gb.toFixed(0)} GB` : '—'}
            {storage.disk_model ? ` · ${storage.disk_model}` : ''}
          </p>
        </div>

        {/* Battery */}
        <div className="rounded-lg border border-[#263859] bg-[#111C33] p-3.5">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-[#E2E8F0]">Baterai & Daya</span>
            <span className={`font-mono-tabular font-semibold ${statusTextClass(battery.status)}`}>
              {battery.present ? statusLabelId(battery.status) : 'Tidak Ada Baterai'}
            </span>
          </div>
          <p className="mt-1.5 font-mono-tabular text-xl font-bold text-[#F8FAFC]">
            {battery.present && battery.percent !== null ? `${battery.percent.toFixed(0)}%` : 'AC'}
          </p>
          <p className="mt-1 text-xs text-[#CBD5E1]">
            {battery.present
              ? battery.charging
                ? 'Sedang mengisi daya (AC terpasang)'
                : 'Menggunakan baterai'
              : 'PC Desktop atau baterai tidak terdeteksi'}
          </p>
          {battery.present ? (
            <p className="mt-1 font-mono-tabular text-[11px] text-[#94A3B8]">
              Kesehatan:{' '}
              {battery.health_percent !== null
                ? `${battery.health_percent.toFixed(0)}%`
                : 'Sensor tidak tersedia'}
            </p>
          ) : null}
        </div>

        {/* Network */}
        <div className="rounded-lg border border-[#263859] bg-[#111C33] p-3.5">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-[#E2E8F0]">Jaringan</span>
            <span
              className={`font-mono-tabular font-semibold ${
                network.connected ? 'text-[#34D399]' : 'text-[#FB7185]'
              }`}
            >
              {network.connected ? 'Terhubung' : 'Terputus'}
            </span>
          </div>
          <p className="mt-1.5 truncate text-sm font-bold text-[#F8FAFC]">
            {network.active_adapter ?? (network.connected ? 'Adaptor Aktif' : 'Tidak ada adaptor')}
          </p>
          <p className="mt-2 font-mono-tabular text-[11px] text-[#CBD5E1]">
            Unduh:{' '}
            {network.download_kbps !== null ? `${network.download_kbps.toFixed(1)} KB/s` : '—'} ·
            Unggah: {network.upload_kbps !== null ? `${network.upload_kbps.toFixed(1)} KB/s` : '—'}
          </p>
        </div>

        {/* GPU */}
        <div className="rounded-lg border border-[#263859] bg-[#111C33] p-3.5">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-[#E2E8F0]">Grafis (GPU)</span>
            <span className={`font-mono-tabular font-semibold ${statusTextClass(gpu.status)}`}>
              {statusLabelId(gpu.status)}
            </span>
          </div>
          <p className="mt-1.5 truncate text-sm font-bold text-[#F8FAFC]">
            {gpu.name ?? 'Sensor GPU tidak tersedia'}
          </p>
          <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 font-mono-tabular text-[11px] text-[#CBD5E1]">
            <span>
              Beban:{' '}
              {gpu.utilization_percent !== null ? `${gpu.utilization_percent.toFixed(0)}%` : '—'}
            </span>
            <span>
              Suhu:{' '}
              {gpu.temperature_celsius !== null ? `${gpu.temperature_celsius.toFixed(1)} °C` : '—'}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
