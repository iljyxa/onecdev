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
export const VERIFIED_ADAPTER_ASSETS: readonly AdapterAsset[] = [{
  version: '0.4.1-pr19-0debd40',
  rid: 'linux-x64',
  sha256: '59c4e26477e0559c4e7dfade2ecdb8c4ef5a115865d8907547eedb83305dcf1d',
  entry: 'onec-debug-adapter/OnecDebugAdapter',
}];

export function selectAdapterAsset(platform: NodeJS.Platform, arch: string, assets = VERIFIED_ADAPTER_ASSETS): AdapterAsset | undefined {
  const os = platform === 'win32' ? 'win' : platform === 'darwin' ? 'osx' : platform === 'linux' ? 'linux' : undefined;
  if (!os || (arch !== 'x64' && !(os === 'osx' && arch === 'arm64'))) { return undefined; }
  return assets.find(asset => asset.rid === `${os}-${arch}`);
}
