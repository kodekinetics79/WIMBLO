// Rewrites docs/api/openapi.json from the endpoints the server serves. A test fails when they differ.
import {writeFile} from 'node:fs/promises';
import {openApiDocument} from '../server/production/publicApi/openapi.js';

await writeFile(new URL('../docs/api/openapi.json',import.meta.url),JSON.stringify(openApiDocument(),null,1)+'\n');
