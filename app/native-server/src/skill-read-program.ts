import { createHash } from 'node:crypto';

export class UnsupportedReadOnlyProgramError extends Error {
  readonly status = 'unsupported';
  readonly retry = false;

  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedReadOnlyProgramError';
  }
}

export interface ReadOnlyDomField {
  name: string;
  selector: string;
  fallbackSelectors?: string[];
  value: 'text' | 'attribute';
  attribute?: string;
  multiple?: boolean;
}

export interface ReadOnlyDomConfig {
  fields: ReadOnlyDomField[];
  deep?: boolean;
}

export interface ReadOnlyProgramStep {
  tool: 'chrome_javascript';
  args: {
    program: typeof DOM_EXTRACTION_PROGRAM_ALIAS;
    config: ReadOnlyDomConfig;
  };
  resultPath: '/result';
}

export const DOM_EXTRACTION_PROGRAM_ALIAS = 'dom-extract';
export const DOM_EXTRACTION_MAX_MATCHES = 250;
export const DOM_EXTRACTION_MAX_VALUE_CHARS = 10_000;

export const DOM_EXTRACTION_PROGRAM = `const config = input && input.config;
if (!config || !Array.isArray(config.fields) || config.fields.length < 1 || config.fields.length > 32) {
  return { success: false, status: 'invalid_config', message: 'DOM extraction requires 1-32 fields' };
}
if (!document || (typeof document.querySelector !== 'function' && typeof document.querySelectorAll !== 'function')) {
  return { success: false, status: 'invalid_page', message: 'document query APIs are unavailable' };
}
const fields = {};
const roots = [document];
let skippedFrames = 0;
if (config.deep === true) {
  const visited = new Set(roots);
  for (const root of roots) {
    for (const element of root.querySelectorAll('*')) {
      let child = element.shadowRoot;
      if (element.localName === 'iframe' || element.localName === 'frame') {
        try { child = element.contentDocument; } catch { child = null; }
        if (!child) skippedFrames++;
      }
      if (child && !visited.has(child)) {
        visited.add(child);
        roots.push(child);
      }
    }
  }
}
const queries = new Map();
function select(selector, many) {
  const cached = queries.get(selector);
  if (cached && (!many || cached.many)) return cached;
  const nodes = [];
  let count = 0;
  for (const root of roots) {
    if (!many && typeof root.querySelector === 'function') {
      const first = root.querySelector(selector);
      if (first) { nodes.push(first); count = 1; break; }
    } else {
      const matches = root.querySelectorAll(selector);
      count += matches.length;
      if (!many && count) { nodes.push(matches[0]); count = 1; break; }
      if (count <= ${DOM_EXTRACTION_MAX_MATCHES}) nodes.push(...matches);
    }
  }
  const result = { nodes, many, count };
  queries.set(selector, result);
  return result;
}
for (let index = 0; index < config.fields.length; index += 1) {
  const field = config.fields[index];
  if (!field || typeof field.name !== 'string' || typeof field.selector !== 'string' || !('value' in field)) {
    return { success: false, status: 'invalid_config', message: 'DOM extraction field shape is invalid', field: String(field && field.name || index) };
  }
  if (field.value !== 'text' && field.value !== 'attribute') {
    return { success: false, status: 'invalid_config', message: 'DOM extraction value must be text or attribute', field: field.name };
  }
  if (Object.prototype.hasOwnProperty.call(fields, field.name)) {
    return { success: false, status: 'invalid_config', message: 'DOM extraction field names must be unique', field: field.name };
  }
  let nodes;
  try {
    const many = field.multiple === true;
    if (many && typeof document.querySelectorAll !== 'function') {
      return { success: false, status: 'invalid_page', message: 'document.querySelectorAll is unavailable', field: field.name };
    }
    let result = select(field.selector, many);
    for (const selector of field.fallbackSelectors || []) {
      if (result.count) break;
      result = select(selector, many);
    }
    if (result.count > ${DOM_EXTRACTION_MAX_MATCHES}) {
      return { success: false, status: 'limit_exceeded', field: field.name, count: result.count, limit: ${DOM_EXTRACTION_MAX_MATCHES} };
    }
    nodes = many ? result.nodes : result.nodes.slice(0, 1);
  } catch (error) {
    return { success: false, status: 'invalid_selector', message: String(error && error.message || error), field: field.name };
  }
  const values = [];
  for (let nodeIndex = 0; nodeIndex < nodes.length; nodeIndex += 1) {
    const node = nodes[nodeIndex];
    let value;
    if (field.value === 'text') value = String(node && (node.innerText ?? node.textContent) || '').trim();
    else if (field.value === 'attribute') {
      const attribute = typeof node.getAttribute === 'function' ? node.getAttribute(field.attribute) : null;
      value = attribute === null || attribute === undefined ? null : String(attribute);
    }
    if (typeof value === 'string' && value.length > ${DOM_EXTRACTION_MAX_VALUE_CHARS}) {
      return { success: false, status: 'value_limit_exceeded', field: field.name, index: nodeIndex, length: value.length, limit: ${DOM_EXTRACTION_MAX_VALUE_CHARS} };
    }
    values.push(value);
  }
  if (field.multiple === true) fields[field.name] = values;
  else fields[field.name] = values.length ? values[0] : null;
}
return { success: true, fields, sources: { page: location.href, ...(skippedFrames ? { skippedFrames } : {}) } };`;

export const DOM_EXTRACTION_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    success: { const: true },
    fields: {
      type: 'object',
      additionalProperties: {
        oneOf: [
          { type: 'string' },
          { type: 'null' },
          { type: 'array', items: { oneOf: [{ type: 'string' }, { type: 'null' }] } },
        ],
      },
    },
    sources: {
      type: 'object',
      properties: {
        page: { type: 'string', minLength: 1 },
        skippedFrames: { type: 'integer', minimum: 1 },
      },
      required: ['page'],
      additionalProperties: false,
    },
  },
  required: ['success', 'fields', 'sources'],
  additionalProperties: false,
};

const FIELD_KEYS = new Set([
  'name',
  'selector',
  'value',
  'attribute',
  'multiple',
  'fallbackSelectors',
]);
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const ATTRIBUTE_NAME = /^[A-Za-z_:][A-Za-z0-9:_.-]{0,127}$/;

export function assertReadOnlyDomConfig(value: unknown): ReadOnlyDomConfig {
  const fail = (message: string): never => {
    throw new UnsupportedReadOnlyProgramError(
      `Unsupported read-only DOM extraction config: ${message}`,
    );
  };
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('config must be an object');
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => key !== 'fields' && key !== 'deep'))
    fail('unknown config key');
  if (record.deep !== undefined && typeof record.deep !== 'boolean') fail('deep must be boolean');
  const rawFields = record.fields;
  if (!Array.isArray(rawFields) || rawFields.length < 1 || rawFields.length > 32) {
    fail('fields must contain 1-32 entries');
  }

  const names = new Set<string>();
  const fields = (rawFields as unknown[]).map((item, index): ReadOnlyDomField => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return fail(`field ${index} must be an object`);
    }
    const field = item as Record<string, unknown>;
    if (Object.keys(field).some((key) => !FIELD_KEYS.has(key))) {
      fail(`field ${index} has an unknown option`);
    }
    if (typeof field.name !== 'string' || !FIELD_NAME.test(field.name)) {
      fail(`field ${index} name must match ${FIELD_NAME.source}`);
    }
    if (names.has(field.name as string)) fail(`field name ${String(field.name)} is duplicated`);
    names.add(field.name as string);
    if (
      typeof field.selector !== 'string' ||
      field.selector.length < 1 ||
      field.selector.length > 512 ||
      field.selector.includes('\0')
    ) {
      fail(`field ${String(field.name)} selector must be 1-512 characters without NUL`);
    }
    const value = field.value;
    if (value !== 'text' && value !== 'attribute') {
      fail(`field ${String(field.name)} value must be text or attribute`);
    }
    const mode = value as 'text' | 'attribute';
    if (field.multiple !== undefined && typeof field.multiple !== 'boolean') {
      fail(`field ${String(field.name)} multiple must be boolean`);
    }

    const normalized: ReadOnlyDomField = {
      name: field.name as string,
      selector: field.selector as string,
      value: mode,
    };
    if (mode === 'attribute') {
      if (typeof field.attribute !== 'string' || !ATTRIBUTE_NAME.test(field.attribute)) {
        fail(`field ${String(field.name)} attribute name is invalid`);
      }
      normalized.attribute = field.attribute as string;
    } else if (field.attribute !== undefined) {
      fail(`field ${String(field.name)} attribute is only valid for attribute reads`);
    }
    if (field.fallbackSelectors !== undefined) {
      const selectors = field.fallbackSelectors;
      if (
        !Array.isArray(selectors) ||
        selectors.length > 4 ||
        selectors.some(
          (selector) =>
            typeof selector !== 'string' ||
            !selector.trim() ||
            selector.length > 512 ||
            selector.includes('\0'),
        )
      )
        return fail(`field ${String(field.name)} requires at most four fallback selectors`);
      normalized.fallbackSelectors = [...selectors];
    }
    if (field.multiple === true) normalized.multiple = true;
    return normalized;
  });

  return { fields, ...(record.deep === true && { deep: true }) };
}

export function createDomExtractionStep(config: unknown): ReadOnlyProgramStep {
  return {
    tool: 'chrome_javascript',
    args: {
      program: DOM_EXTRACTION_PROGRAM_ALIAS,
      config: assertReadOnlyDomConfig(config),
    },
    resultPath: '/result',
  };
}

export function programHash(code: string): string {
  return createHash('sha256').update(code).digest('hex');
}

export const DOM_EXTRACTION_PROGRAM_HASH = programHash(DOM_EXTRACTION_PROGRAM);
export const LEGACY_DOM_EXTRACTION_HASH =
  '4c32c6f61632f73b566f999bbb1873f00a423b1c232fa1421f2000c4e9ab177a';

export const PUBLISHED_READ_ONLY_PROGRAMS: Readonly<Record<string, string>> = Object.freeze({
  'arxiv-paper-search': '74ee6b79af86e6bc62e83a0eb95f6e95792f56fe2e778db41aa0d7bad0f0ecee',
  'bilibili-popular-videos': 'ccd894b96de51e1b52d4cf1a0ab5cbe8e1dbe405143c85320369567d0f376954',
  'bilibili-video-detail': '940f9aaeb008fbf3f1d3180cb60c6b0efd6588d74dfbca4cd1384b0a225f94b7',
  'douban-subject-search': '29078191e28a476dde368eab39810e763eb41f5201646cbdd9e877df1b61a423',
  'github-issue-thread': '4e2e21ce0247a08544fd7a8ca0bce3ee84cf2e06c0086f02d9e2488b81cb05ef',
  'github-releases': 'ffeb9927272d61573f1c645b005e042078500cc5d64b66e11e97ee37ad00b33a',
  'github-repo-readme': '55d7de67ff423593ce21c586f0650043a50b10b60abe86d2d4835982c91c872f',
  'github-repo-search': '070a4a381bf288609353a7a963ebed85a5f4d596796e50b76f073023f12cf0a1',
  'google-maps-place-detail': '3ece2afdbd0db77a5f3f6fae8004010438d4307d0ed6b10a0b2a158b11b274c4',
  'google-maps-place-reviews': '8aa741399386d304542f52d96687ae9a98fd762937438ea1403902b19821f5b6',
  'google-maps-place-search': 'a67bfafc7a12eece2add21c4111f7bc718d53a5e1a0f482d8aa6e13755d64f5f',
  'hackernews-top-stories': '469599ae5c7c31ad823430fc80c9bbd88c174f70b087a0579bd5efb9d2d81320',
  'linkedin-company-read': 'fc21695cba16a5b7984ec4877e7c34b100a1b7f37ef36b8ab20531e87bcc4b5f',
  'linkedin-job-detail': 'ed99edf850a2b61568a986db3c8edde1b8edb131c324afe1603202de61ec2916',
  'linkedin-job-search': '522ca7c61cfaacb86e74a90bafd3808b5dc9efc805ab44703120f69b0b308efa',
  'linkedin-profile-read': '485805b633c9aeb073fa3ae30de064b13340bff000993ca9e395119b00f3d734',
  'mdn-search': '5a7f4278f1da1c5f0d8552bfb58ef8d1e3c719de09dc7890e4f21c1a1563b5e1',
  'npm-compare': 'b578f8c38b77bddcdc3805faba9c90b5e3c5e58c7ac34eaad3fbe0461335beb9',
  'reddit-post-read': 'c936724e18636e2322f0b1986ea6ac62c2ab8d37a63fb878c420b717b39ba073',
  'reddit-search': '99f9977947515cef15f95e0e1ab0bcd4c5351aaaecbe365a5204d095497e98bb',
  'reddit-subreddit-posts': '8fdbdf11bcd512d07676e82d315c9dcd1ce432c321340c42b4b39eaf31f88703',
  'v2ex-node-topics': 'c25312a140e0ddb5d937130cdbb2c75aa7d6245e7f4c6d388ebef057bef9950f',
  'v2ex-topic-read': 'ee9ae86e6881e38a540d9efc51fd7282dd069195a33e700d3ae786122140b5c2',
  'x-post-detail': 'e12c30c845fd7cd8f060412bca097ab98819cdd17e9ae1f6b52915c34b8c63be',
  'x-profile-posts': '55edec0691f869a8519919fd7d29438af7558d3037cc67b4630909c423627e64',
  'x-search-thread': '3c28794cfb290c72c7372c20238f5b67fee279f72b4ceaf0a51679a77a2648e2',
  'x-visible-thread': '32ba7d34a192d2a8ffb844228e060268015c31c7777f1540981682eea2f06252',
  'xiaohongshu-author-summary': '3c51b60a2867d48d55e199f4afe8cbd5599386fc245b5a7e868c504142d9e3da',
  'xiaohongshu-dots-search': '4d63aea84d5aa7c74fc0411218da7368a7db6d2e809747a310c2d0b4bd7023ec',
  'xiaohongshu-media-discovery': 'a401010da37adf3926d9f9ed6e5467dadfec9a73cbff582e3617cd0685e07b71',
  'xiaohongshu-note-detail': 'b75b5f6cb42ba22743f01eb30864e54a5b0967f08abc23ede23da3e591065347',
  'xiaohongshu-visible-search': '988badef18ebde0bc605833e26df5db23d4d9c499e3d5f560c74bfc5b0bc8fdf',
  'youtube-search-videos': 'a785f0308d3ce487a68c0abba4a211f1aa6e4fa81cd6991407190c1b4655e53f',
  'youtube-video-read': '9d035555e6521f7e0abf51768dd19930c2251f028aaf5254e8b06f5228e9bbbd',
  'zhihu-public-search': 'b7e0f8a85f88573e263892ea57534c9fbb1ee591edbf1b793d97ccfaabfb03ae',
});

/**
 * Previously reviewed built-in read-only program hashes retained for safe execution
 * and rollback of already-verified versions when a newer bundled revision changes
 * JavaScript and fails validation. Omit a prior hash here to explicitly revoke it.
 */
export const PREVIOUS_PUBLISHED_READ_ONLY_PROGRAMS: Readonly<Record<string, readonly string[]>> =
  Object.freeze({
    'arxiv-paper-search': Object.freeze([
      '0906e373effed1d7b4a38107fd9e7a66261ac88719da82e73ae916243935e6c9',
      '1f6378bf28a7f2148df33f6fdc9e1aaeba11af8d314e4b4dbca74e1aca4f23b4',
      'efed78c2afbcc5e735451981b5b8911b7d3c22fa1a0cac811fa04b84d2c5fd07',
    ]),
    'bilibili-popular-videos': Object.freeze([
      '450dc01c9a427ccd7ec17c1422983b1fa8b00e87f33118c30f4763bd737943d3',
      '9365eeb13a6dd90bb5114282b92381b5cf5e9865a2778c1cce276924cf2d35f1',
    ]),
    'bilibili-video-detail': Object.freeze([
      'd2da238b495b8980d072cdc380f9f637d20487cc847e543d66780e0bb8ec88b2',
    ]),
    'douban-subject-search': Object.freeze([
      '8cb13fcc166b9364f01f1b216563920bc03efc97db2634dc4d5c8961fd581878',
      '7869ff54f2133f35a91f2384b1ed19ecfd55a8fb34606d2f377ec203cac27bdb',
    ]),
    'github-issue-thread': Object.freeze([
      '384e5adeab48a56892583d00d96db6f6af6a53c70aa3e13f9b0ed4e4423cde70',
    ]),
    'github-releases': Object.freeze([
      'f629eb72cf3c97505029d424eb60b65e8236b331f9a5f30a4556fd64cec34ad4',
      '34bee85d1ab7184f5a065dc61a8faf57e680681f0dd6fb23917bdeb8a6e5b8cd',
    ]),
    'github-repo-readme': Object.freeze([
      'f9fc48e7f46d395e9eadc5ec6ac0f89f97a232ed0d4c5e47ecda16d78d09df67',
    ]),
    'github-repo-search': Object.freeze([
      'dcd573dbcf66e4071186c4a69c226af984f095cac13ce5f2aca974016fe871f2',
      '12e93f0ca4606fcc825b983bbdc00e68e1a873a36649277d838ec15abe3f48ec',
      'b27fe5abc092e7a0d38f0fe90eb323c7943967befa50ea85fe0858c7ae104222',
    ]),
    'google-maps-place-detail': Object.freeze([
      'c23c9b3f665f88153b2a32aabdbe0705812a83a5185cd9d55dbf9b82124c7ad3',
      '034aab5afc7019a8b2b0a3844cb690e160274839009352308c00c36befa73318',
    ]),
    'google-maps-place-reviews': Object.freeze([
      '8a9fe327957f4fcb50b094023d82fe073fc73336bb992eb6883507b71fd2c962',
    ]),
    'google-maps-place-search': Object.freeze([
      '62a6e60b7be0820bac88274f2915ff6a01011f8d8508ed253d192fda81161326',
    ]),
    'hackernews-top-stories': Object.freeze([
      'b53a79f0d90f3beaf246337508b2fe971f5558d9052255e46d95d7091f77d30',
    ]),
    'linkedin-job-detail': Object.freeze([
      '6a50a15eeac8d8c672f9676ba3a8681211c630f89d4f321016880c1194146180',
    ]),
    'linkedin-job-search': Object.freeze([
      '1e05274cb5289a6b328f7d61c1806bbbc03fcc4418c0e0ca1a3105270b0f3046',
    ]),
    'mdn-search': Object.freeze([
      '43737a8e5d4169a6c45e5b0ca0008d6ca6e7804c0f82dddf5cf3c6777f1aae2b',
      '24042671b563ec9c4eeb3bb41349a82e6beeedf8460bdcd1e056d4468de656a0',
      '533aa263b275356f18068c86d6cb1f240412f4a4dc2866fb9c5a58065cb6f17f',
      '1ff226134f13fd1b923623887628b96256d51c9535a08f5c3df3a19a5ebb02ad',
      '71dd52d5cd2e11b63c7de68264197edecec948a56707ced47ff23277ac5b245e',
    ]),
    'npm-compare': Object.freeze([
      'ead55b7b52e965c16e9902c916306f955a259ee860a78fd66981909f18e9436e',
      '5785a9129d5c88e4df8a8b25745fa095e163b91eb1ee0477f58081e8a9329401',
    ]),
    'reddit-post-read': Object.freeze([
      'e40f0b8e5f99607b7ef691cfd98985500d31b82edee0d3c942ed87d0a63de8e3',
      'ef4f788eaeee0fe5ca33db705d6331726ad4cf6d739e4ab60972d949e35544b2',
      'a8db61c52d2246b417374436cab2867cf51082c73d45102040ceaec2d8264cbf',
    ]),
    'reddit-subreddit-posts': Object.freeze([
      '789f71122d0772072cda01d718ed29f97dfbeb49f84643b1935972e9013e75b3',
      'cc9dc138b60209908aab7cb49205321ce59f480f6d744e8938e444dc230f2d0b',
    ]),
    'v2ex-node-topics': Object.freeze([
      'a5dfb4036c8107c02a58e61d29af7f1d86c3a59f5969d3b0d45221e6c913f95b',
      'ab6b30af79f295bae137b928a6284574f58858c63dcd3e84f597d9dda7ae11b3',
    ]),
    'v2ex-topic-read': Object.freeze([
      '9477b4a08c9debbdf09c02d2a546bf4d958c24ddfd2bd65e941569b5dc4954fb',
    ]),
    'x-post-detail': Object.freeze([
      '8e0d1b748e5c3da41fcf43893e191e121cc48a3d9ff201da0f0ee2c351158704',
      '78984214bb468aa11e1a14592be92e2068cd5a1a0a6c1f22d0ba87cb522bbabe',
    ]),
    'x-profile-posts': Object.freeze([
      '237de91423e253d59c7ff0a14da994a7c7d959df81f89ea9e9907b2ea1f7c749',
      'fb0869522e1aff847a4a70c124bd42712107bb3ba2b1d061073e2faa55e41064',
      'f4fed984860f39f7c28f798df0a878c1224a8a0b3551834f72f02eff9d244b14',
      '0df6ed3703aec5713946014de767236c67bddce4092ea1c9426d647c21a7bdb2',
    ]),
    'x-search-thread': Object.freeze([
      '93b0017e6c95b8d9925a0498e4ffaee1379e1abacb6d56349dd138232f8577ca',
      '405b4148642c646c7b60117aaabf99a68f4e5616d7db88d51646116490e9fc87',
      '14a365274c995e6c76159e4bdeadec2eadd30152b340e21bf52a41ac7f95a57d',
      'f92986d0c7d618296abcb4d9234dd0fcda17ab10674c7d2c1f9b1411331e8dc6',
      '59fb2cd25479f332563c217bad8722c388967864bc056dd6f98e970ce11d6c11',
    ]),
    'x-visible-thread': Object.freeze([
      '7a1d2eca167c5ebe29a66e6679396c73ad58ca003dc37ecf80918d846eb88ecd',
      '9db24745e0451e22390001e825e9fd6a229d461d52383b8caa19bea6ebc0f710',
      '0ca61ddfb91bc18c7edd2ad209a485923ac2fc4c4c9a326977c06b64e014b145',
    ]),
    'xiaohongshu-author-summary': Object.freeze([
      '56afb9e423af5560976d8c153c69e434b284ed3848fef1cc64915c376b511f4c',
    ]),
    'xiaohongshu-dots-search': Object.freeze([
      '0dce41190e32aecce4960a2a55336299c9bf3e13ae0b5005da62df7d5d9f68a8',
    ]),
    'xiaohongshu-media-discovery': Object.freeze([
      '881c37dcb8b453513ed1c5b7f78129e4b647efd6e53177b2317354d745276273',
    ]),
    'xiaohongshu-note-detail': Object.freeze([
      '8bf9f387990b6fb3e59f2037d86e8e82ab595b0d405425eba7340d69eaa984a6',
    ]),
    'xiaohongshu-visible-search': Object.freeze([
      '5e3f49b8c7026097973d4474e5697fffd13b9e924d30304b47a7b1083ff1bed1',
      'f1c8072b7a5f4f7372e97d6cea175c200f855a1310cbbf20b6be7c6e8ff52b5f',
      '90f747d255965ae5f2be515b6c917033f9520bfb7ac89c35688a520a341dcb5d',
    ]),
    'youtube-search-videos': Object.freeze([
      '1674502d1cc388acae729313553e7f1c254fab920b772c85abd08c72ce539d2a',
      'f5aa24d95aac9610b541590106bef037ec7833cd43f1f69ec4f1974977bf0a01',
      '4a4e2a8b5316920c1229815a926921527b85dd9bc0388b9dcb9708fca0d5a9c0',
      'a088545e157be5be1bcd1ed7148db3d7c6ffd7e7d69ed149fddbf60a2dfd2070',
    ]),
    'youtube-video-read': Object.freeze([
      '533713af9067d07616aac51e2e6538f4c7e7814a6d260461c012b3bdce94371c',
      '86ed74b0ee1a335be453bb71250cf8bccb6b1c0f8c504f8316d21ef220c696fe',
      'b0c33f1c76499c2913461e553466a8ff648094990b8677631239b6fe5b11ace5',
      'c04a1ce517c6dd6e53d2a9b7af226d3b78254889a64c0cd09ac891abbce55225',
    ]),
  });
