import uploadWorker from '../../worker-cloudflare/worker-upload/src/index';
import image2txtWorker from '../../worker-cloudflare/worker-image2txt/src/index';
import storyWorker from '../../worker-cloudflare/worker-story/src/index';
import comicWorker from '../../worker-cloudflare/worker-comic/src/index';
import debugWorker from '../../worker-cloudflare/worker-debug/src/index';
import * as dailyReview from '../../worker-cloudflare/worker-story/src/daily-review';
import storyProfilesCatalog from '../../worker-cloudflare/worker-story/config/story-profiles.json';
import { defaultModel as defaultComicModel, isModel as isComicModel, models as comicModels, uuid as uuidRegex } from '../../worker-cloudflare/worker-comic/config/models.mjs';

const comicCatalog = { defaultModel: defaultComicModel, isModel: isComicModel, models: comicModels, uuid: uuidRegex };

export { uploadWorker, image2txtWorker, storyWorker, comicWorker, debugWorker, dailyReview, storyProfilesCatalog, comicCatalog };
