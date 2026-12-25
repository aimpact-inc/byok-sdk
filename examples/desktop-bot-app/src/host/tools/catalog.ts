import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { EMAIL_REPLY, MEETING_MINUTES, WEEKLY_REPORT, XIAOHONGSHU_WRITING } from './catalog-skills.ts';
import { missingFor, type CatalogNeeds, type NeedsCheck } from './needs.ts';
import type { CatalogCategory, CatalogEntryView, CatalogProgram, CatalogPublisher } from './types.ts';

/**
 * The Tools catalog (#2896, owner 2026-12-08: "我们自己维护一份目录"): the 精选 / 新上架 shelves of Settings › Tools.
 * This file is its single source; a change to it is a reviewed diff. No usage counts are shown, because none are known.
 *
 * An entry is a skill from one of two places:
 * - `github`: an open-source skill folder pinned to one commit, every file by size and sha256
 *   (`scripts/pin-catalog-skill.mjs` prints the list). The Host downloads exactly these files and refuses any other byte.
 * - `bundled`: a skill this app writes itself (`catalog-skills.ts`), shipped inside the Host.
 *
 * This list contains skills. Reviewed MCP connections are maintained in `connections.ts`. Every skill
 * must fit the SDK's skill folder rules (128 files, 4 MiB, 256 KiB a file, safe relative names); the limits were raised
 * for Anthropic's Excel, Word and PowerPoint skills (owner 2026-12-08). An entry lists the programs and Python packages
 * it runs (`needs`); the Host checks this computer and a card that lacks one says so and cannot be added. The app
 * installs none of them.
 */
export interface CatalogFile {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

export type CatalogSource =
  | { readonly kind: 'github'; readonly repo: string; readonly commit: string; readonly folder: string; readonly files: readonly CatalogFile[] }
  | { readonly kind: 'bundled'; readonly files: Readonly<Record<string, string>> };

export interface CatalogEntry {
  readonly id: string;
  readonly category: CatalogCategory;
  readonly publisher: CatalogPublisher;
  readonly verified: boolean;
  readonly featured: boolean;
  readonly addedOn: string;
  readonly source: CatalogSource;
  /** What the skill runs on this computer beyond its own files; checked before it shows as addable. */
  readonly needs?: CatalogNeeds;
}

/** anthropics/skills, Apache-2.0 per skill (each folder below carries its LICENSE.txt). */
const ANTHROPIC_SKILLS = { kind: 'github', repo: 'anthropics/skills', commit: 'c82f95bc9d46711013adb11f692bcd915f559ce0' } as const;

/** google-gemini/demolab, Apache-2.0. */
const GOOGLE_DEMOLAB = { kind: 'github', repo: 'google-gemini/demolab', commit: '19edd061dae1c4d792928177b7b8a16f0de8e7b6' } as const;

export const CATALOG: readonly CatalogEntry[] = [
  {
    id: 'pdf', category: 'docs', publisher: 'anthropic', verified: true, featured: true, addedOn: '2026-12-08',
    // SKILL.md reads and merges with pypdf and pulls tables with pdfplumber.
    needs: { python: [{ module: 'pypdf', package: 'pypdf' }, { module: 'pdfplumber', package: 'pdfplumber' }] },
    source: {
      ...ANTHROPIC_SKILLS,
      folder: 'skills/pdf',
      files: [
        { path: 'FORMS.md', bytes: 11857, sha256: 'd5df5757e23634cd8a1a37e092af6c3b3b63afb3fd3ce86337fce9017cc3ee9f' },
        { path: 'LICENSE.txt', bytes: 11357, sha256: '58d1e17ffe5109a7ae296caafcadfdbe6a7d176f0bc4ab01e12a689b0499d8bd' },
        { path: 'REFERENCE.md', bytes: 16724, sha256: '07af9a8f59e77e88fe9b238a403348244f38a4771c54911c412716d8f88f0ea9' },
        { path: 'SKILL.md', bytes: 8058, sha256: 'd1c7caf5f35eb7d37877dd7fc33a095037be2b34fb5d2f7f4d43bde3165bb4ee' },
        { path: 'scripts/check_bounding_boxes.py', bytes: 2774, sha256: '0ced522402dd7b3c82a0be9518cf4e485fa9cc0467d7beab6ddb04cb36fcc3e1' },
        { path: 'scripts/check_fillable_fields.py', bytes: 268, sha256: '1fe10b9980a5493c9bbec8c20630c603eaa475b45403751c08f26738736647b8' },
        { path: 'scripts/convert_pdf_to_images.py', bytes: 1008, sha256: '7f58e292a67e18a8ff000d30bad2469389546731f7e8a698cc1d0aed001ea15d' },
        { path: 'scripts/create_validation_image.py', bytes: 1258, sha256: '8fa9fd7962c9f940045b81cf6b991e7c1057c1838e3f9cc6d305007a222ffebf' },
        { path: 'scripts/extract_form_field_info.py', bytes: 4300, sha256: 'bb235b36f497bbb1c7c6821cecf527bbba7213520de11219da99f7b13a38c109' },
        { path: 'scripts/extract_form_structure.py', bytes: 3945, sha256: '6814e3fe8f78c2b16d766c132b5a727ff7a31b71d76a7d46bd6e40fe50bc97c5' },
        { path: 'scripts/fill_fillable_fields.py', bytes: 3819, sha256: 'd140872c2e92e41b1e05370ae8d270c5b7f5ebdf55d9905f03bc974a9c708ff5' },
        { path: 'scripts/fill_pdf_form_with_annotations.py', bytes: 3235, sha256: '8a56e063a49ed53c0b0e1d312ecf8023af76816ed139486ec3b539873de202fd' },
      ],
    },
  },
  {
    id: 'xlsx', category: 'data', publisher: 'anthropic', verified: true, featured: true, addedOn: '2026-12-08',
    // SKILL.md › Dependencies: openpyxl and pandas, and LibreOffice for the mandatory formula recalculation.
    needs: { programs: ['soffice'], python: [{ module: 'openpyxl', package: 'openpyxl' }, { module: 'pandas', package: 'pandas' }] },
    source: {
      ...ANTHROPIC_SKILLS,
      folder: 'skills/xlsx',
      files: [
        { path: 'LICENSE.txt', bytes: 11357, sha256: '58d1e17ffe5109a7ae296caafcadfdbe6a7d176f0bc4ab01e12a689b0499d8bd' },
        { path: 'SKILL.md', bytes: 9770, sha256: 'f32b1c2b5d5d31e02964df110d6489613d9345f86830c118cfe24159d8448ce6' },
        { path: 'scripts/office/helpers/__init__.py', bytes: 4042, sha256: '5c456ffc522900399b5f9402f92d66aaf2d9f87655d236c69f60bf07f4fd7c9b' },
        { path: 'scripts/office/helpers/pptx_chart.py', bytes: 9938, sha256: 'aed734e9a6c743ae712fc228c868bf0f6abcfb6a53549eefb19081b15d240fda' },
        { path: 'scripts/office/helpers/pptx_slide.py', bytes: 3352, sha256: '06fe06953bf038826b85ecc142f4dc9299a37fa0c4e4dd9b00b10486df33524d' },
        { path: 'scripts/office/helpers/pptx_theme.py', bytes: 3510, sha256: 'ebb54c56e9c13807f5f98f0cae22d47cdd0162da8525eaa664e3f2c8c8d6bb03' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/dml-chart.xsd', bytes: 74984, sha256: '41b93bd8857cc68b1e43be2806a872d736a9bdd6566900062d8fdb57d7bbb354' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/dml-chartDrawing.xsd', bytes: 6956, sha256: '3fd0586f2637b98bb9886f0e0b67d89e1cc987c2d158cc7deb5f5b9890ced412' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/dml-diagram.xsd', bytes: 51302, sha256: '29b254ee0d10414a8504b5a08149c7baec35a60d5ff607d6b3f492aa36815f40' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/dml-lockedCanvas.xsd', bytes: 624, sha256: '5cb76dabd8b97d1e9308a1700b90c20139be4d50792d21a7f09789f5cccd6026' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/dml-main.xsd', bytes: 152039, sha256: '5375417f0f5394b8dd1a7035b9679151f19a6b65df309dec10cfb4a420cb00e9' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/dml-picture.xsd', bytes: 1231, sha256: '5d389d42befbebd91945d620242347caecd3367f9a3a7cf8d97949507ae1f53c' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/dml-spreadsheetDrawing.xsd', bytes: 8862, sha256: 'b4532b6d258832953fbb3ee4c711f4fe25d3faf46a10644b2505f17010d01e88' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/dml-wordprocessingDrawing.xsd', bytes: 14795, sha256: 'bdad416b096b61d37b71603b2c949484f9070c830bdaeba93bf35e15c8900614' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/pml.xsd', bytes: 83612, sha256: 'd173c3e5d61e42e2e3a97226c632fd2ab7cc481fc4e492365b87024ab546daff' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/shared-additionalCharacteristics.xsd', bytes: 1269, sha256: '3c6709101c6aaa82888df5d8795c33f9e857196790eb320d9194e64be2b6bdd8' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/shared-bibliography.xsd', bytes: 7328, sha256: '0b364451dc36a48dd6dae0f3b6ada05fd9b71e5208211f8ee5537d7e51a587e2' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/shared-commonSimpleTypes.xsd', bytes: 6382, sha256: 'e2abacbb9a55ce1365f8961bc1b1395bbc811e512b111000d8c333f98458dece' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/shared-customXmlDataProperties.xsd', bytes: 1248, sha256: '0ef4bb354ff44b923564c4ddbdda5987919d220225129ec94614a618ceafc281' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/shared-customXmlSchemaProperties.xsd', bytes: 880, sha256: '0d103b99a4a8652f8871552a69d42d2a3760ac6a5e3ef02d979c4273257ff6a4' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/shared-documentPropertiesCustom.xsd', bytes: 2608, sha256: '9c085407751b9061c1f996f6c39ce58451be22a8d334f09175f0e89e42736285' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/shared-documentPropertiesExtended.xsd', bytes: 3507, sha256: 'bc92e36ccd233722d4c5869bec71ddc7b12e2df56059942cce5a39065cc9c368' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/shared-documentPropertiesVariantTypes.xsd', bytes: 7507, sha256: '7b5b7413e2c895b1e148e82e292a117d53c7ec65b0696c992edca57b61b4a74b' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/shared-math.xsd', bytes: 23313, sha256: '3213ef1631606250f5010b42cad7ef716f7c59426367798e33c374c0ec391d3a' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/shared-relationshipReference.xsd', bytes: 1367, sha256: '12264f3c03d738311cd9237d212f1c07479e70f0cbe1ae725d29b36539aef637' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/sml.xsd', bytes: 242277, sha256: 'beffeed56945c22a77440122c8bdc426f3fcbe7f3b12ea0976c770d1f8d54578' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/vml-main.xsd', bytes: 26148, sha256: 'f5ee623b08b6a66935e5aced2f5d8ad0fc71bf9e8e833cd490150c0fa94b8763' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/vml-officeDrawing.xsd', bytes: 25279, sha256: '585bedc1313b40888dcc544cb74cd939a105ee674f3b1d3aa1cc6d34f70ff155' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/vml-presentationDrawing.xsd', bytes: 535, sha256: '133c9f64a5c5d573b78d0a474122b22506d8eadb5e063f67cdbbb8fa2f161d0e' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/vml-spreadsheetDrawing.xsd', bytes: 5712, sha256: '6bdeb169c3717eb01108853bd9fc5a3750fb1fa5b82abbdd854d49855a40f519' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/vml-wordprocessingDrawing.xsd', bytes: 4010, sha256: '475dcae1e7d1ea46232db6f8481040c15e53a52a3c256831d3df204212b0e831' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/wml.xsd', bytes: 171367, sha256: 'c2dd9f61f892deae6acd8d20771ea79b12018af25f3bf8d06639c8542d218cfd' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/xml.xsd', bytes: 4646, sha256: 'a539aa2fb154fa50e0f5cc97e6ad7cbc66f8ec3e3746f61ec6a8b0d5d15ecdf2' },
        { path: 'scripts/office/schemas/ecma/fouth-edition/opc-contentTypes.xsd', bytes: 1963, sha256: '9e0b7209fc69ab11987900404540969976000c5ebe4d4f58c43dc3842886bf3a' },
        { path: 'scripts/office/schemas/ecma/fouth-edition/opc-coreProperties.xsd', bytes: 2515, sha256: '451958454e8588dfc7cd945981ada142ca06ff3307937f5700df059c2b307fa8' },
        { path: 'scripts/office/schemas/ecma/fouth-edition/opc-digSig.xsd', bytes: 2856, sha256: '6de111e11403f7cd49027400755bae0ea1cabef2815f09bd40a24f0017613b24' },
        { path: 'scripts/office/schemas/ecma/fouth-edition/opc-relationships.xsd', bytes: 1344, sha256: 'f565adfef5a502044abc3a9153e157edc25af78304d335994afb958874b15e26' },
        { path: 'scripts/office/schemas/mce/mc.xsd', bytes: 3127, sha256: '3a37e461ecf5a8670fdec34029703401f8728ab9c96ec1739a6ae58d55212413' },
        { path: 'scripts/office/schemas/microsoft/wml-2010.xsd', bytes: 26549, sha256: '568b26ee156cb9549aa439ca2158965f77b7c1602b7e0316f40ac6cf586e35f2' },
        { path: 'scripts/office/schemas/microsoft/wml-2012.xsd', bytes: 3745, sha256: '0fa75578a000439a7988ba0c59fdc69f774bbd416cbacc14d07125b3f686cb74' },
        { path: 'scripts/office/schemas/microsoft/wml-2018.xsd', bytes: 901, sha256: 'be0ff793a22dd31384650c3a4da14c2fa8062751c2e97b0e5ee852bda13c60ad' },
        { path: 'scripts/office/schemas/microsoft/wml-cex-2018.xsd', bytes: 1778, sha256: 'fddc2b880cabb9005aebbc7e783e53c19fec1c03df7d0e2f2076a33a0fdfd081' },
        { path: 'scripts/office/schemas/microsoft/wml-cid-2016.xsd', bytes: 1002, sha256: '127ca209fa73d7cb708449cb355c871867948a96e4a74f7bf5811ef62d17991d' },
        { path: 'scripts/office/schemas/microsoft/wml-sdtdatahash-2020.xsd', bytes: 600, sha256: '842e7163409c8d74f4d7088a8bc99500d80bc75332681a0980055b08f374a604' },
        { path: 'scripts/office/schemas/microsoft/wml-symex-2015.xsd', bytes: 745, sha256: '16f6f8072249f431370723c2cd8974672e0d9c897e00e97dd918079df934871b' },
        { path: 'scripts/office/soffice.py', bytes: 9100, sha256: 'bcfa227707681ffbecc0f0af5c4e7155407b3baaf5cec5cdd41387c97cdd40c7' },
        { path: 'scripts/office/validate.py', bytes: 7808, sha256: '8c10ec61d8e880877515019e1fe8fab9a1f590c9e50ed0631418e960aca1e313' },
        { path: 'scripts/office/validators/__init__.py', bytes: 336, sha256: '83e0f035c5abea238d3f2c3968afbd511ed022b527b7c9cb60a9434cc34ff987' },
        { path: 'scripts/office/validators/base.py', bytes: 34369, sha256: '6129ec6a4fc0a4aa78af1434f9baa73994cc24d3261afda4e680e00f215cbf3b' },
        { path: 'scripts/office/validators/docx.py', bytes: 19745, sha256: '7b0f1a23c9cd9ff07187d9d7d359f62317f94a5e389d63fd19766e1688a195a2' },
        { path: 'scripts/office/validators/pptx.py', bytes: 21058, sha256: '3a100ec5f00ae183bca67f4aaa8e3e902caee60254e141b8120f32c53d85cee7' },
        { path: 'scripts/office/validators/redlining.py', bytes: 18983, sha256: 'f9c4455adc32b3890d5203d6c25d868d98d7e970bbad76b686f502950737599a' },
        { path: 'scripts/recalc.py', bytes: 34340, sha256: '7265aa4a41f5273596ee5694ce8a4d881c18adafb6203fece769107d08403263' },
      ],
    },
  },
  {
    id: 'docx', category: 'docs', publisher: 'anthropic', verified: true, featured: true, addedOn: '2026-12-08',
    // SKILL.md › Dependencies: the docx npm package (installed by the AI on first use), pandoc, LibreOffice and Poppler;
    // its editing scripts import defusedxml and lxml.
    needs: {
      programs: ['node', 'pandoc', 'soffice', 'pdftoppm'],
      python: [{ module: 'defusedxml', package: 'defusedxml' }, { module: 'lxml', package: 'lxml' }],
    },
    source: {
      ...ANTHROPIC_SKILLS,
      folder: 'skills/docx',
      files: [
        { path: 'LICENSE.txt', bytes: 11357, sha256: '58d1e17ffe5109a7ae296caafcadfdbe6a7d176f0bc4ab01e12a689b0499d8bd' },
        { path: 'SKILL.md', bytes: 7488, sha256: '895d5aa6c4cd98e4aed4c995d846f056f3549086e79bcd6617afea6014f82288' },
        { path: 'scripts/__init__.py', bytes: 1, sha256: '01ba4719c80b6fe911b091a7c05124b64eeece964e09c058ef8f9805daca546b' },
        { path: 'scripts/accept_changes.py', bytes: 4051, sha256: '0c991d2bc7304a1248e9f3bf9b1498f0b6e76641fc457e7cbd73c99b4eef3a74' },
        { path: 'scripts/comment.py', bytes: 14054, sha256: '37d116e5f56bb142b208c6c6a4bbcf960495abf470ddb7c6675ccfac864ba3d7' },
        { path: 'scripts/merge_runs.py', bytes: 9398, sha256: '3ab367fd7fba4647943d0aa5e65203b15458551410f5ffc821d902616a4b9f40' },
        { path: 'scripts/office/helpers/__init__.py', bytes: 4042, sha256: '5c456ffc522900399b5f9402f92d66aaf2d9f87655d236c69f60bf07f4fd7c9b' },
        { path: 'scripts/office/helpers/pptx_chart.py', bytes: 9938, sha256: 'aed734e9a6c743ae712fc228c868bf0f6abcfb6a53549eefb19081b15d240fda' },
        { path: 'scripts/office/helpers/pptx_slide.py', bytes: 3352, sha256: '06fe06953bf038826b85ecc142f4dc9299a37fa0c4e4dd9b00b10486df33524d' },
        { path: 'scripts/office/helpers/pptx_theme.py', bytes: 3510, sha256: 'ebb54c56e9c13807f5f98f0cae22d47cdd0162da8525eaa664e3f2c8c8d6bb03' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/dml-chart.xsd', bytes: 74984, sha256: '41b93bd8857cc68b1e43be2806a872d736a9bdd6566900062d8fdb57d7bbb354' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/dml-chartDrawing.xsd', bytes: 6956, sha256: '3fd0586f2637b98bb9886f0e0b67d89e1cc987c2d158cc7deb5f5b9890ced412' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/dml-diagram.xsd', bytes: 51302, sha256: '29b254ee0d10414a8504b5a08149c7baec35a60d5ff607d6b3f492aa36815f40' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/dml-lockedCanvas.xsd', bytes: 624, sha256: '5cb76dabd8b97d1e9308a1700b90c20139be4d50792d21a7f09789f5cccd6026' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/dml-main.xsd', bytes: 152039, sha256: '5375417f0f5394b8dd1a7035b9679151f19a6b65df309dec10cfb4a420cb00e9' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/dml-picture.xsd', bytes: 1231, sha256: '5d389d42befbebd91945d620242347caecd3367f9a3a7cf8d97949507ae1f53c' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/dml-spreadsheetDrawing.xsd', bytes: 8862, sha256: 'b4532b6d258832953fbb3ee4c711f4fe25d3faf46a10644b2505f17010d01e88' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/dml-wordprocessingDrawing.xsd', bytes: 14795, sha256: 'bdad416b096b61d37b71603b2c949484f9070c830bdaeba93bf35e15c8900614' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/pml.xsd', bytes: 83612, sha256: 'd173c3e5d61e42e2e3a97226c632fd2ab7cc481fc4e492365b87024ab546daff' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/shared-additionalCharacteristics.xsd', bytes: 1269, sha256: '3c6709101c6aaa82888df5d8795c33f9e857196790eb320d9194e64be2b6bdd8' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/shared-bibliography.xsd', bytes: 7328, sha256: '0b364451dc36a48dd6dae0f3b6ada05fd9b71e5208211f8ee5537d7e51a587e2' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/shared-commonSimpleTypes.xsd', bytes: 6382, sha256: 'e2abacbb9a55ce1365f8961bc1b1395bbc811e512b111000d8c333f98458dece' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/shared-customXmlDataProperties.xsd', bytes: 1248, sha256: '0ef4bb354ff44b923564c4ddbdda5987919d220225129ec94614a618ceafc281' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/shared-customXmlSchemaProperties.xsd', bytes: 880, sha256: '0d103b99a4a8652f8871552a69d42d2a3760ac6a5e3ef02d979c4273257ff6a4' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/shared-documentPropertiesCustom.xsd', bytes: 2608, sha256: '9c085407751b9061c1f996f6c39ce58451be22a8d334f09175f0e89e42736285' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/shared-documentPropertiesExtended.xsd', bytes: 3507, sha256: 'bc92e36ccd233722d4c5869bec71ddc7b12e2df56059942cce5a39065cc9c368' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/shared-documentPropertiesVariantTypes.xsd', bytes: 7507, sha256: '7b5b7413e2c895b1e148e82e292a117d53c7ec65b0696c992edca57b61b4a74b' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/shared-math.xsd', bytes: 23313, sha256: '3213ef1631606250f5010b42cad7ef716f7c59426367798e33c374c0ec391d3a' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/shared-relationshipReference.xsd', bytes: 1367, sha256: '12264f3c03d738311cd9237d212f1c07479e70f0cbe1ae725d29b36539aef637' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/sml.xsd', bytes: 242277, sha256: 'beffeed56945c22a77440122c8bdc426f3fcbe7f3b12ea0976c770d1f8d54578' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/vml-main.xsd', bytes: 26148, sha256: 'f5ee623b08b6a66935e5aced2f5d8ad0fc71bf9e8e833cd490150c0fa94b8763' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/vml-officeDrawing.xsd', bytes: 25279, sha256: '585bedc1313b40888dcc544cb74cd939a105ee674f3b1d3aa1cc6d34f70ff155' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/vml-presentationDrawing.xsd', bytes: 535, sha256: '133c9f64a5c5d573b78d0a474122b22506d8eadb5e063f67cdbbb8fa2f161d0e' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/vml-spreadsheetDrawing.xsd', bytes: 5712, sha256: '6bdeb169c3717eb01108853bd9fc5a3750fb1fa5b82abbdd854d49855a40f519' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/vml-wordprocessingDrawing.xsd', bytes: 4010, sha256: '475dcae1e7d1ea46232db6f8481040c15e53a52a3c256831d3df204212b0e831' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/wml.xsd', bytes: 171367, sha256: 'c2dd9f61f892deae6acd8d20771ea79b12018af25f3bf8d06639c8542d218cfd' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/xml.xsd', bytes: 4646, sha256: 'a539aa2fb154fa50e0f5cc97e6ad7cbc66f8ec3e3746f61ec6a8b0d5d15ecdf2' },
        { path: 'scripts/office/schemas/ecma/fouth-edition/opc-contentTypes.xsd', bytes: 1963, sha256: '9e0b7209fc69ab11987900404540969976000c5ebe4d4f58c43dc3842886bf3a' },
        { path: 'scripts/office/schemas/ecma/fouth-edition/opc-coreProperties.xsd', bytes: 2515, sha256: '451958454e8588dfc7cd945981ada142ca06ff3307937f5700df059c2b307fa8' },
        { path: 'scripts/office/schemas/ecma/fouth-edition/opc-digSig.xsd', bytes: 2856, sha256: '6de111e11403f7cd49027400755bae0ea1cabef2815f09bd40a24f0017613b24' },
        { path: 'scripts/office/schemas/ecma/fouth-edition/opc-relationships.xsd', bytes: 1344, sha256: 'f565adfef5a502044abc3a9153e157edc25af78304d335994afb958874b15e26' },
        { path: 'scripts/office/schemas/mce/mc.xsd', bytes: 3127, sha256: '3a37e461ecf5a8670fdec34029703401f8728ab9c96ec1739a6ae58d55212413' },
        { path: 'scripts/office/schemas/microsoft/wml-2010.xsd', bytes: 26549, sha256: '568b26ee156cb9549aa439ca2158965f77b7c1602b7e0316f40ac6cf586e35f2' },
        { path: 'scripts/office/schemas/microsoft/wml-2012.xsd', bytes: 3745, sha256: '0fa75578a000439a7988ba0c59fdc69f774bbd416cbacc14d07125b3f686cb74' },
        { path: 'scripts/office/schemas/microsoft/wml-2018.xsd', bytes: 901, sha256: 'be0ff793a22dd31384650c3a4da14c2fa8062751c2e97b0e5ee852bda13c60ad' },
        { path: 'scripts/office/schemas/microsoft/wml-cex-2018.xsd', bytes: 1778, sha256: 'fddc2b880cabb9005aebbc7e783e53c19fec1c03df7d0e2f2076a33a0fdfd081' },
        { path: 'scripts/office/schemas/microsoft/wml-cid-2016.xsd', bytes: 1002, sha256: '127ca209fa73d7cb708449cb355c871867948a96e4a74f7bf5811ef62d17991d' },
        { path: 'scripts/office/schemas/microsoft/wml-sdtdatahash-2020.xsd', bytes: 600, sha256: '842e7163409c8d74f4d7088a8bc99500d80bc75332681a0980055b08f374a604' },
        { path: 'scripts/office/schemas/microsoft/wml-symex-2015.xsd', bytes: 745, sha256: '16f6f8072249f431370723c2cd8974672e0d9c897e00e97dd918079df934871b' },
        { path: 'scripts/office/soffice.py', bytes: 9100, sha256: 'bcfa227707681ffbecc0f0af5c4e7155407b3baaf5cec5cdd41387c97cdd40c7' },
        { path: 'scripts/office/validate.py', bytes: 7808, sha256: '8c10ec61d8e880877515019e1fe8fab9a1f590c9e50ed0631418e960aca1e313' },
        { path: 'scripts/office/validators/__init__.py', bytes: 336, sha256: '83e0f035c5abea238d3f2c3968afbd511ed022b527b7c9cb60a9434cc34ff987' },
        { path: 'scripts/office/validators/base.py', bytes: 34369, sha256: '6129ec6a4fc0a4aa78af1434f9baa73994cc24d3261afda4e680e00f215cbf3b' },
        { path: 'scripts/office/validators/docx.py', bytes: 19745, sha256: '7b0f1a23c9cd9ff07187d9d7d359f62317f94a5e389d63fd19766e1688a195a2' },
        { path: 'scripts/office/validators/pptx.py', bytes: 21058, sha256: '3a100ec5f00ae183bca67f4aaa8e3e902caee60254e141b8120f32c53d85cee7' },
        { path: 'scripts/office/validators/redlining.py', bytes: 18983, sha256: 'f9c4455adc32b3890d5203d6c25d868d98d7e970bbad76b686f502950737599a' },
        { path: 'scripts/templates/comments.xml', bytes: 2603, sha256: 'a08ba83ee8790ac9e3dc61921f4988f19edd7e06ac09d6f1897a877c1581818d' },
        { path: 'scripts/templates/commentsExtended.xml', bytes: 2611, sha256: '544eeecfeceed4b468fff163cd9c366d33641c8b8ab691ce002576197846afe8' },
        { path: 'scripts/templates/commentsExtensible.xml', bytes: 2707, sha256: 'bad10b3283e6ad6e7ef6d1ca5169683721ed690ee331282c65df04017e080631' },
        { path: 'scripts/templates/commentsIds.xml', bytes: 2619, sha256: 'db20f9616e004ec42ef736e80c2384e45db0f8d1194d31dc8b37c7d6ecdd6420' },
        { path: 'scripts/templates/people.xml', bytes: 115, sha256: '056f63aa1197fd8c9dda980c9f1b9ff016fd5fa4a462df8aec5f384f39d23e37' },
      ],
    },
  },
  {
    id: 'pptx', category: 'design', publisher: 'anthropic', verified: true, featured: true, addedOn: '2026-12-08',
    // SKILL.md › Dependencies: pptxgenjs (npm, installed by the AI on first use), LibreOffice and Poppler for the
    // required visual check; python-pptx, Pillow, defusedxml and lxml for its scripts.
    needs: {
      programs: ['node', 'soffice', 'pdftoppm'],
      python: [
        { module: 'pptx', package: 'python-pptx' },
        { module: 'PIL', package: 'Pillow' },
        { module: 'defusedxml', package: 'defusedxml' },
        { module: 'lxml', package: 'lxml' },
      ],
    },
    source: {
      ...ANTHROPIC_SKILLS,
      folder: 'skills/pptx',
      files: [
        { path: 'LICENSE.txt', bytes: 11357, sha256: '58d1e17ffe5109a7ae296caafcadfdbe6a7d176f0bc4ab01e12a689b0499d8bd' },
        { path: 'SKILL.md', bytes: 28365, sha256: '598c981d93f2173b251f86a4bc94e9fb4e4f5ddaa314ba2dd4eca24b7a07808e' },
        { path: 'scripts/__init__.py', bytes: 0, sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' },
        { path: 'scripts/add_slide.py', bytes: 18831, sha256: '23a4c66a9f43e651189cbc9f82ba0a8271d19dc8d44cf0c426dda66f7eb6a93a' },
        { path: 'scripts/apply_theme.js', bytes: 7291, sha256: 'e440b33c43f2e707076cb64b57ca926ce886564b115c19ee23ac487bdb1a6259' },
        { path: 'scripts/clean.py', bytes: 10415, sha256: '5c808cd4dff7e02661ef3c68b5917f4e25097cc6610c92a3a7df4a6366a5c3c1' },
        { path: 'scripts/office/helpers/__init__.py', bytes: 4042, sha256: '5c456ffc522900399b5f9402f92d66aaf2d9f87655d236c69f60bf07f4fd7c9b' },
        { path: 'scripts/office/helpers/pptx_chart.py', bytes: 9938, sha256: 'aed734e9a6c743ae712fc228c868bf0f6abcfb6a53549eefb19081b15d240fda' },
        { path: 'scripts/office/helpers/pptx_slide.py', bytes: 3352, sha256: '06fe06953bf038826b85ecc142f4dc9299a37fa0c4e4dd9b00b10486df33524d' },
        { path: 'scripts/office/helpers/pptx_theme.py', bytes: 3510, sha256: 'ebb54c56e9c13807f5f98f0cae22d47cdd0162da8525eaa664e3f2c8c8d6bb03' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/dml-chart.xsd', bytes: 74984, sha256: '41b93bd8857cc68b1e43be2806a872d736a9bdd6566900062d8fdb57d7bbb354' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/dml-chartDrawing.xsd', bytes: 6956, sha256: '3fd0586f2637b98bb9886f0e0b67d89e1cc987c2d158cc7deb5f5b9890ced412' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/dml-diagram.xsd', bytes: 51302, sha256: '29b254ee0d10414a8504b5a08149c7baec35a60d5ff607d6b3f492aa36815f40' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/dml-lockedCanvas.xsd', bytes: 624, sha256: '5cb76dabd8b97d1e9308a1700b90c20139be4d50792d21a7f09789f5cccd6026' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/dml-main.xsd', bytes: 152039, sha256: '5375417f0f5394b8dd1a7035b9679151f19a6b65df309dec10cfb4a420cb00e9' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/dml-picture.xsd', bytes: 1231, sha256: '5d389d42befbebd91945d620242347caecd3367f9a3a7cf8d97949507ae1f53c' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/dml-spreadsheetDrawing.xsd', bytes: 8862, sha256: 'b4532b6d258832953fbb3ee4c711f4fe25d3faf46a10644b2505f17010d01e88' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/dml-wordprocessingDrawing.xsd', bytes: 14795, sha256: 'bdad416b096b61d37b71603b2c949484f9070c830bdaeba93bf35e15c8900614' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/pml.xsd', bytes: 83612, sha256: 'd173c3e5d61e42e2e3a97226c632fd2ab7cc481fc4e492365b87024ab546daff' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/shared-additionalCharacteristics.xsd', bytes: 1269, sha256: '3c6709101c6aaa82888df5d8795c33f9e857196790eb320d9194e64be2b6bdd8' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/shared-bibliography.xsd', bytes: 7328, sha256: '0b364451dc36a48dd6dae0f3b6ada05fd9b71e5208211f8ee5537d7e51a587e2' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/shared-commonSimpleTypes.xsd', bytes: 6382, sha256: 'e2abacbb9a55ce1365f8961bc1b1395bbc811e512b111000d8c333f98458dece' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/shared-customXmlDataProperties.xsd', bytes: 1248, sha256: '0ef4bb354ff44b923564c4ddbdda5987919d220225129ec94614a618ceafc281' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/shared-customXmlSchemaProperties.xsd', bytes: 880, sha256: '0d103b99a4a8652f8871552a69d42d2a3760ac6a5e3ef02d979c4273257ff6a4' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/shared-documentPropertiesCustom.xsd', bytes: 2608, sha256: '9c085407751b9061c1f996f6c39ce58451be22a8d334f09175f0e89e42736285' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/shared-documentPropertiesExtended.xsd', bytes: 3507, sha256: 'bc92e36ccd233722d4c5869bec71ddc7b12e2df56059942cce5a39065cc9c368' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/shared-documentPropertiesVariantTypes.xsd', bytes: 7507, sha256: '7b5b7413e2c895b1e148e82e292a117d53c7ec65b0696c992edca57b61b4a74b' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/shared-math.xsd', bytes: 23313, sha256: '3213ef1631606250f5010b42cad7ef716f7c59426367798e33c374c0ec391d3a' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/shared-relationshipReference.xsd', bytes: 1367, sha256: '12264f3c03d738311cd9237d212f1c07479e70f0cbe1ae725d29b36539aef637' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/sml.xsd', bytes: 242277, sha256: 'beffeed56945c22a77440122c8bdc426f3fcbe7f3b12ea0976c770d1f8d54578' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/vml-main.xsd', bytes: 26148, sha256: 'f5ee623b08b6a66935e5aced2f5d8ad0fc71bf9e8e833cd490150c0fa94b8763' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/vml-officeDrawing.xsd', bytes: 25279, sha256: '585bedc1313b40888dcc544cb74cd939a105ee674f3b1d3aa1cc6d34f70ff155' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/vml-presentationDrawing.xsd', bytes: 535, sha256: '133c9f64a5c5d573b78d0a474122b22506d8eadb5e063f67cdbbb8fa2f161d0e' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/vml-spreadsheetDrawing.xsd', bytes: 5712, sha256: '6bdeb169c3717eb01108853bd9fc5a3750fb1fa5b82abbdd854d49855a40f519' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/vml-wordprocessingDrawing.xsd', bytes: 4010, sha256: '475dcae1e7d1ea46232db6f8481040c15e53a52a3c256831d3df204212b0e831' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/wml.xsd', bytes: 171367, sha256: 'c2dd9f61f892deae6acd8d20771ea79b12018af25f3bf8d06639c8542d218cfd' },
        { path: 'scripts/office/schemas/ISO-IEC29500-4_2016/xml.xsd', bytes: 4646, sha256: 'a539aa2fb154fa50e0f5cc97e6ad7cbc66f8ec3e3746f61ec6a8b0d5d15ecdf2' },
        { path: 'scripts/office/schemas/ecma/fouth-edition/opc-contentTypes.xsd', bytes: 1963, sha256: '9e0b7209fc69ab11987900404540969976000c5ebe4d4f58c43dc3842886bf3a' },
        { path: 'scripts/office/schemas/ecma/fouth-edition/opc-coreProperties.xsd', bytes: 2515, sha256: '451958454e8588dfc7cd945981ada142ca06ff3307937f5700df059c2b307fa8' },
        { path: 'scripts/office/schemas/ecma/fouth-edition/opc-digSig.xsd', bytes: 2856, sha256: '6de111e11403f7cd49027400755bae0ea1cabef2815f09bd40a24f0017613b24' },
        { path: 'scripts/office/schemas/ecma/fouth-edition/opc-relationships.xsd', bytes: 1344, sha256: 'f565adfef5a502044abc3a9153e157edc25af78304d335994afb958874b15e26' },
        { path: 'scripts/office/schemas/mce/mc.xsd', bytes: 3127, sha256: '3a37e461ecf5a8670fdec34029703401f8728ab9c96ec1739a6ae58d55212413' },
        { path: 'scripts/office/schemas/microsoft/wml-2010.xsd', bytes: 26549, sha256: '568b26ee156cb9549aa439ca2158965f77b7c1602b7e0316f40ac6cf586e35f2' },
        { path: 'scripts/office/schemas/microsoft/wml-2012.xsd', bytes: 3745, sha256: '0fa75578a000439a7988ba0c59fdc69f774bbd416cbacc14d07125b3f686cb74' },
        { path: 'scripts/office/schemas/microsoft/wml-2018.xsd', bytes: 901, sha256: 'be0ff793a22dd31384650c3a4da14c2fa8062751c2e97b0e5ee852bda13c60ad' },
        { path: 'scripts/office/schemas/microsoft/wml-cex-2018.xsd', bytes: 1778, sha256: 'fddc2b880cabb9005aebbc7e783e53c19fec1c03df7d0e2f2076a33a0fdfd081' },
        { path: 'scripts/office/schemas/microsoft/wml-cid-2016.xsd', bytes: 1002, sha256: '127ca209fa73d7cb708449cb355c871867948a96e4a74f7bf5811ef62d17991d' },
        { path: 'scripts/office/schemas/microsoft/wml-sdtdatahash-2020.xsd', bytes: 600, sha256: '842e7163409c8d74f4d7088a8bc99500d80bc75332681a0980055b08f374a604' },
        { path: 'scripts/office/schemas/microsoft/wml-symex-2015.xsd', bytes: 745, sha256: '16f6f8072249f431370723c2cd8974672e0d9c897e00e97dd918079df934871b' },
        { path: 'scripts/office/soffice.py', bytes: 9100, sha256: 'bcfa227707681ffbecc0f0af5c4e7155407b3baaf5cec5cdd41387c97cdd40c7' },
        { path: 'scripts/office/validate.py', bytes: 7808, sha256: '8c10ec61d8e880877515019e1fe8fab9a1f590c9e50ed0631418e960aca1e313' },
        { path: 'scripts/office/validators/__init__.py', bytes: 336, sha256: '83e0f035c5abea238d3f2c3968afbd511ed022b527b7c9cb60a9434cc34ff987' },
        { path: 'scripts/office/validators/base.py', bytes: 34369, sha256: '6129ec6a4fc0a4aa78af1434f9baa73994cc24d3261afda4e680e00f215cbf3b' },
        { path: 'scripts/office/validators/docx.py', bytes: 19745, sha256: '7b0f1a23c9cd9ff07187d9d7d359f62317f94a5e389d63fd19766e1688a195a2' },
        { path: 'scripts/office/validators/pptx.py', bytes: 21058, sha256: '3a100ec5f00ae183bca67f4aaa8e3e902caee60254e141b8120f32c53d85cee7' },
        { path: 'scripts/office/validators/redlining.py', bytes: 18983, sha256: 'f9c4455adc32b3890d5203d6c25d868d98d7e970bbad76b686f502950737599a' },
        { path: 'scripts/slide_text.py', bytes: 4446, sha256: '0deab09d4ae494411ee893f9c69fffc19fe264a6053990a2f066334c0d88d422' },
        { path: 'scripts/thumbnail.py', bytes: 9802, sha256: '94ef83a84346aa2d63913de0d42bb2fe902ccdc17bfac6130096ca758381793c' },
      ],
    },
  },
  {
    id: 'xiaohongshu-writing', category: 'writing', publisher: 'app', verified: true, featured: true, addedOn: '2026-12-08',
    source: { kind: 'bundled', files: { 'SKILL.md': XIAOHONGSHU_WRITING } },
  },
  {
    id: 'weekly-report', category: 'writing', publisher: 'app', verified: true, featured: true, addedOn: '2026-12-08',
    source: { kind: 'bundled', files: { 'SKILL.md': WEEKLY_REPORT } },
  },
  {
    id: 'meeting-minutes', category: 'docs', publisher: 'app', verified: true, featured: false, addedOn: '2026-12-08',
    source: { kind: 'bundled', files: { 'SKILL.md': MEETING_MINUTES } },
  },
  {
    id: 'email-reply', category: 'calendar', publisher: 'app', verified: true, featured: false, addedOn: '2026-12-08',
    source: { kind: 'bundled', files: { 'SKILL.md': EMAIL_REPLY } },
  },
  {
    id: 'theme-factory', category: 'design', publisher: 'anthropic', verified: true, featured: false, addedOn: '2026-12-08',
    source: {
      ...ANTHROPIC_SKILLS,
      folder: 'skills/theme-factory',
      files: [
        { path: 'LICENSE.txt', bytes: 11345, sha256: 'bc6b3af2f331cbc7fb0da1344efb2cbe5877a31498b4d70dbc7000f3405a1362' },
        { path: 'SKILL.md', bytes: 3124, sha256: 'c35893e221e28895c52143cc11bf30e41a44817796b39d4b15727dadc9796552' },
        { path: 'theme-showcase.pdf', bytes: 124310, sha256: '3e126eca9fe99088051f7cb984c97cedb31c7d9e09ce0ba5d61bd01e70a0d253' },
        { path: 'themes/arctic-frost.md', bytes: 544, sha256: '868a75a8fb5b2a61d0f0ab87c437fe632d3cbab6371c418f06aa2816ac109ae0' },
        { path: 'themes/botanical-garden.md', bytes: 519, sha256: '222cb8e7496abc9b75b29453c809fb9839e7e4b01fa45deecdd896b38d087765' },
        { path: 'themes/desert-rose.md', bytes: 496, sha256: 'bd065b8629be3b64655183927e248e3d892a27b8d184b009cfba89c96102744f' },
        { path: 'themes/forest-canopy.md', bytes: 506, sha256: 'ecb722efa24688e808b5bf323c334ca2349e989cfddd72ce8400ce5d4c4bd3e7' },
        { path: 'themes/golden-hour.md', bytes: 528, sha256: '3444a00df971d3c2f06b665e21a2e9eb5d7d7d6f6281f2758773b8345776a139' },
        { path: 'themes/midnight-galaxy.md', bytes: 513, sha256: '0e134c4c0324df41e34ac314269aa6829cd378cf3c304b31858d0cd158d2f944' },
        { path: 'themes/modern-minimalist.md', bytes: 549, sha256: 'b8bc572b75948d4df69c401af703b9262ed6820a3ceb270da30a529e92763614' },
        { path: 'themes/ocean-depths.md', bytes: 555, sha256: 'a7ad8eec85341dbfcb2665da827a4b6a4baee08ab3335ac02421f18e6b46b2e2' },
        { path: 'themes/sunset-boulevard.md', bytes: 558, sha256: '658af11ab04be4923692571081ffb42a428141ae537703117b9236d9f8ee22a3' },
        { path: 'themes/tech-innovation.md', bytes: 547, sha256: '183648163026dd5eeba3df5effa335b55ba333c3ee1fe215278605e55f40a52a' },
      ],
    },
  },
  {
    id: 'deep-research', category: 'web', publisher: 'google', verified: true, featured: true, addedOn: '2026-12-25',
    source: {
      ...GOOGLE_DEMOLAB,
      folder: 'skills/deep-research',
      files: [
        { path: 'SKILL.md', bytes: 2286, sha256: '1eff0251aaba9328e134afab64e5ca145dc22956e3c7b564fc5731f15c0b0c96' },
      ],
    },
  },
  {
    id: 'gemini-frontend-design', category: 'design', publisher: 'google', verified: true, featured: true, addedOn: '2026-12-25',
    source: {
      ...GOOGLE_DEMOLAB,
      folder: 'skills/gemini-frontend-design',
      files: [
        { path: 'SKILL.md', bytes: 15982, sha256: 'ddb259be8994bd83beaac0c70eaa0d199175c4b54e4200bed5b82c0ec1614e23' },
      ],
    },
  },
  {
    id: 'nano-banana-parallax', category: 'design', publisher: 'google', verified: true, featured: false, addedOn: '2026-12-25',
    needs: { programs: ['node'] },
    source: {
      ...GOOGLE_DEMOLAB,
      folder: 'skills/nano-banana-parallax',
      files: [
        { path: 'SKILL.md', bytes: 26663, sha256: '371fbf3253e50abd6fff43b7c2107c69c27ac1c8196a3ff5969cea38c46f2403' },
        { path: 'references/prompt-recipes.md', bytes: 10308, sha256: '215d40060f6d434c3fdae485f59ec2dfda3b6fdd45a19503a09715b3f1014e05' },
        { path: 'scripts/layer_pipeline.mjs', bytes: 28238, sha256: '79e0523248b845f4506e8655f5b26f980064973e994a1c4d431dc5da10366b72' },
        { path: 'scripts/package-lock.json', bytes: 37898, sha256: 'c709e4dd47c43712b132ff80859e61d0b2426351cd68fad6dc3e1efb57f6c691' },
        { path: 'scripts/package.json', bytes: 400, sha256: 'a4763bfef781ab5dea974e83a35be4d519ae79b220509734f27224c13c554524' },
        { path: 'scripts/qa_capture.mjs', bytes: 14260, sha256: '0c970ecb012fe1fed848acd726d7f274237d2aee38e962ec6d643097535bda29' },
      ],
    },
  },
  {
    id: 'research-visuals', category: 'data', publisher: 'google', verified: true, featured: false, addedOn: '2026-12-25',
    needs: { programs: ['python3'] },
    source: {
      ...GOOGLE_DEMOLAB,
      folder: 'skills/research-visuals',
      files: [
        { path: 'SKILL.md', bytes: 4852, sha256: '2c1572884b3c4c7a111ab966cf52f32c4c6fd69b39beea7edc97df19c8a39d44' },
        { path: 'references/nano-banana-3.md', bytes: 7982, sha256: '34affcdad8d99b2ee29743d92b4f4a95f29c3ec73bfd3c0a166ece444c94a1c9' },
        { path: 'scripts/nb3.py', bytes: 6066, sha256: '63f3f97b489b490423f53250c3608db4773f8a9b761104367f4ed9567f850489' },
      ],
    },
  },
];

const DOWNLOAD_TIMEOUT_MS = 30_000;

/** Why adding a catalog entry stopped before the skill library saw it. */
export class CatalogInstallError extends Error {
  constructor(readonly code: 'catalog_download_failed' | 'catalog_content_mismatch', message: string) {
    super(message);
    this.name = 'CatalogInstallError';
  }
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** The folder's content identity: every file's path and hash, so a new pin lands in a new folder. */
function revisionOf(entry: CatalogEntry): string {
  const files = entry.source.kind === 'github'
    ? entry.source.files.map(file => `${file.path}\0${file.sha256}`)
    : Object.entries(entry.source.files).map(([file, text]) => `${file}\0${sha256(Buffer.from(text, 'utf8'))}`);
  return sha256(Buffer.from(files.sort().join('\n'), 'utf8')).slice(0, 16);
}

/** `<root>/<id>`: every revision of an entry lives below it, so a library skill there came from this entry. */
export function catalogEntryRoot(root: string, entry: CatalogEntry): string {
  return path.join(root, entry.id);
}

/** Where an entry's current revision lives once added. */
export function catalogEntryFolder(root: string, entry: CatalogEntry): string {
  return path.join(catalogEntryRoot(root, entry), revisionOf(entry));
}

async function exists(folder: string): Promise<boolean> {
  try {
    return (await stat(folder)).isDirectory();
  } catch {
    return false;
  }
}

async function download(fetchImpl: typeof fetch, url: string, file: CatalogFile, signal?: AbortSignal): Promise<Buffer> {
  let response: Response;
  try {
    const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
    response = await fetchImpl(url, { signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]), redirect: 'follow' });
  } catch (error) {
    throw new CatalogInstallError('catalog_download_failed', `Could not download ${file.path}: ${(error as Error).message}`);
  }
  if (!response.ok) throw new CatalogInstallError('catalog_download_failed', `Could not download ${file.path}: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.byteLength !== file.bytes || sha256(bytes) !== file.sha256) {
    throw new CatalogInstallError('catalog_content_mismatch', `${file.path} is not the file the catalog pins`);
  }
  return bytes;
}

/**
 * Puts an entry's skill folder on disk and returns it: an existing folder of the same revision is reused, otherwise
 * every file is fetched (or taken from the Host) and checked first, written to a fresh folder, then renamed into place,
 * so the library never sees a half-written skill.
 */
export async function materializeCatalogEntry(root: string, entry: CatalogEntry, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const folder = catalogEntryFolder(root, entry);
  if (await exists(folder)) return folder;
  const contents = new Map<string, Buffer>();
  if (entry.source.kind === 'github') {
    const { repo, commit, folder: inside } = entry.source;
    for (const file of entry.source.files) {
      contents.set(file.path, await download(fetchImpl, `https://raw.githubusercontent.com/${repo}/${commit}/${inside}/${file.path}`, file, signal));
    }
  } else {
    for (const [file, text] of Object.entries(entry.source.files)) contents.set(file, Buffer.from(text, 'utf8'));
  }
  const parent = catalogEntryRoot(root, entry);
  const staging = path.join(parent, `.staging-${randomUUID()}`);
  try {
    for (const [file, bytes] of contents) {
      const target = path.join(staging, ...file.split('/'));
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, bytes, { mode: 0o644 });
    }
    signal?.throwIfAborted();
    await rename(staging, folder);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    if (await exists(folder)) return folder;
    throw error;
  }
  return folder;
}

/** Every program and Python module the catalog's entries need, for one check of this computer. */
function allNeeds(entries: readonly CatalogEntry[]): { programs: CatalogProgram[]; modules: string[] } {
  const programs = new Set<CatalogProgram>();
  const modules = new Set<string>();
  for (const entry of entries) {
    for (const program of entry.needs?.programs ?? []) programs.add(program);
    for (const python of entry.needs?.python ?? []) {
      programs.add('python3');
      modules.add(python.module);
    }
  }
  return { programs: [...programs], modules: [...modules] };
}

/**
 * The renderer's view of each entry, given the folders the skill library holds and this computer's programs.
 * A registered skill can need a program again if that program is uninstalled.
 */
export async function catalogView(root: string, skillPaths: ReadonlySet<string>, check: NeedsCheck, entries = CATALOG): Promise<CatalogEntryView[]> {
  const wanted = allNeeds(entries);
  const found = await check(wanted.programs, wanted.modules);
  return entries.map((entry) => {
    const added = catalogEntryIsAdded(root, entry, skillPaths);
    const missing = missingFor(entry.needs, found);
    return {
      id: entry.id,
      kind: 'skill',
      category: entry.category,
      publisher: entry.publisher,
      verified: entry.verified,
      featured: entry.featured,
      addedOn: entry.addedOn,
      status: missing.length > 0 ? 'needs_program' : added ? 'added' : 'addable',
      missing,
    };
  });
}

export function catalogEntryIsAdded(root: string, entry: CatalogEntry, skillPaths: ReadonlySet<string>): boolean {
  const prefix = catalogEntryRoot(root, entry) + path.sep;
  return [...skillPaths].some(folder => folder.startsWith(prefix));
}
