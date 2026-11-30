import { defineUnlistedScript } from 'wxt/utils/define-unlisted-script';
import { installAccessibilityTreeHelper } from '../inject-scripts/accessibility-tree-helper.js';

export default defineUnlistedScript({ globalName: false, main: installAccessibilityTreeHelper });
