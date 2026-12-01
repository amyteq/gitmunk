// Skills that prepare scratch files or use host tools first can validate the selected file before that work.
import { readSettings } from './settings.mjs';

try {
  readSettings();
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
