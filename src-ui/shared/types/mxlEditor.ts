/**
 * Типы визуального редактора MXL для webview. Единый источник — доменный
 * протокол `src/domain/mxl/MxlEditorProtocol.ts` и модель `MxlModel.ts`.
 */
export type {
  MxlCellRef,
  MxlCellPropertyKey,
  MxlEditOperation,
  MxlPropertyOptionDto,
  MxlPropertyControlDto,
  MxlPropertySectionDto,
  MxlEditorAreaDto,
  MxlEditorStateDto,
  MxlEditorStatusKind,
  MxlEditorValidationIssueDto,
  MxlEditorUiMessage,
  MxlEditorIncomingMessage,
  MxlEditorHostMessage,
} from '../../../src/domain/mxl/MxlEditorProtocol';

export type {
  MxlDefinition,
  MxlFontDefinition,
  MxlStyleDefinition,
  MxlAreaDefinition,
  MxlRowDefinition,
  MxlCellInput,
  MxlCellDefinition,
  MxlSheetRowDefinition,
  MxlSheetDefinition,
  MxlHorizontalAlignment,
  MxlVerticalAlignment,
  MxlBorderWidth,
  MxlAreaType,
} from '../../../src/domain/mxl/MxlModel';
