import * as fs from 'fs';
import { readMetadataRootUuid } from './MetadataRootUuidReader';
import { extractSimpleTag } from './XmlUtils';

/** Идентификация основной конфигурации из `Configuration.xml` для проверки совместимости обновлений. */
export interface ConfigurationIdentity {
  readonly uuid: string;
  readonly version: string;
  readonly vendor: string;
  readonly name: string;
}

/** Читает uuid, версию, поставщика и имя конфигурации из XML-выгрузки. */
export function readConfigurationIdentity(configXmlPath: string): ConfigurationIdentity {
  const xml = fs.readFileSync(configXmlPath, 'utf-8');
  return {
    uuid: readMetadataRootUuid(xml) ?? '',
    version: extractSimpleTag(xml, 'Version') ?? '',
    vendor: extractSimpleTag(xml, 'Vendor') ?? '',
    name: extractSimpleTag(xml, 'Name') ?? '',
  };
}
