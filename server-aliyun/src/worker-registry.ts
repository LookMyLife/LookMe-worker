import uploadWorker from '../../worker-cloudflare/worker-upload/src/index';
import image2txtWorker from '../../worker-cloudflare/worker-image2txt/src/index';
import storyWorker from '../../worker-cloudflare/worker-story/src/index';
import comicWorker from '../../worker-cloudflare/worker-comic/src/index';
import debugWorker from '../../worker-cloudflare/worker-debug/src/index';
import * as dailyReview from '../../worker-cloudflare/worker-story/src/daily-review';

export { uploadWorker, image2txtWorker, storyWorker, comicWorker, debugWorker, dailyReview };
