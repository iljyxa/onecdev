export interface AdapterAsset {
  version: string;
  rid: string;
  /** При отсутствии URL можно использовать только проверенный локальный архив. */
  url?: string;
  sha256: string;
  entry: string;
}

// v0.4.1 имеет дефект команд шага. Добавлять сюда только прошедшие стенд
// архивы и их фактические контрольные суммы, а не адрес latest.
export const VERIFIED_ADAPTER_ASSETS: readonly AdapterAsset[] = [
  {
    version: '0.4.1-pr19-0debd40',
    rid: 'linux-x64',
    sha256: '59c4e26477e0559c4e7dfade2ecdb8c4ef5a115865d8907547eedb83305dcf1d',
    entry: 'onec-debug-adapter/OnecDebugAdapter',
  },
  {
    // Стендовая сборка из коммита 0debd40 (PR #19): официального релиза с ним ещё нет,
    // поэтому архив импортируется вручную и сверяется по SHA-256.
    version: '0.4.1-pr19-0debd40',
    rid: 'win-x64',
    sha256: 'c6781ba8ab61bbd267c3625b1b33b00166b8d5d78ab0e3c83c1625af7d20fec8',
    entry: 'onec-debug-adapter/OnecDebugAdapter.exe',
  },
];

export function selectAdapterAsset(platform: NodeJS.Platform, arch: string, assets = VERIFIED_ADAPTER_ASSETS): AdapterAsset | undefined {
  const os = platform === 'win32' ? 'win' : platform === 'darwin' ? 'osx' : platform === 'linux' ? 'linux' : undefined;
  if (!os || (arch !== 'x64' && !(os === 'osx' && arch === 'arm64'))) { return undefined; }
  return assets.find(asset => asset.rid === `${os}-${arch}`);
}
