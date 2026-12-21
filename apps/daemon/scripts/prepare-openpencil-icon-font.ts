// Build the private editor on the deployment side. The icon font stays
// with its Sketch owner and is never bundled in the public source tree.
import { writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { openSketchSource } from '../src/services/fig-prototype/sketch-source.js';

const destination = process.argv[2];
if (!destination || !isAbsolute(destination)) throw Error('请指定 OpenPencil 构建输出目录的绝对路径');
const sketch = await openSketchSource();
await writeFile(join(destination, 'DaoCloudIconFont.ttf'), await sketch.iconFont(), { flag: 'wx' });
