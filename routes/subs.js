const {
  initKtuvitManager,
  invalidateKtuvitManager,
} = require("../clients/ktuvit");
const cinemeta = require("../clients/cinemeta");
const { type } = require("../common/ktuvitEnums");
const { getOrFetch } = require("../common/subsCache");
const logger = require("../common/logger");
const { errorDetails } = require("../common/errorDetails");
const config = require("config");
const { distance } = require("fastest-levenshtein");

let ktuvit;

const LOCAL_SERVER_ENCODER_URL = "http://127.0.0.1:11470/subtitles.vtt?from=";
const imdbIDRegex = /^tt\d{7,9}$/;

const initSubs = async (manager) => {
  ktuvit = manager || (await initKtuvitManager());
  logger.info("Done initializing subs.");
};

const exitEarlyWithEmptySubtitlesArray = (res) => {
  res.send({ subtitles: [] });
};

const respondWithUpstreamError = (res) => {
  res.setHeader("Cache-Control", "no-store");
  res.status(200).send({ subtitles: [], cacheMaxAge: 0 });
};

const fetchSubsMiddleware = async (req, res, next) => {
  const manager = req.ktuvitManager || ktuvit;
  try {
    // The log sits inside the callback rather than around getOrFetch so that it
    // only fires when Ktuvit was actually asked. A cached list never reaches
    // here, and a line claiming a fetch that did not happen would make the log
    // useless for telling whether the cache is doing its job.
    const ktuvitFetchedSubs = await getOrFetch(req.title, async () => {
      try {
        const subs = await fetchSubsFromKtuvit(req.title, manager);
        logger.debug("Fetched title subs from Ktuvit.", {
          ktuvitID: req.title?.ktuvitID,
          subsFound: subs?.length ?? 0,
        });
        return subs;
      } catch (err) {
        invalidateKtuvitManager(err, manager);
        throw err;
      }
    });
    req.ktuvitSubs = ktuvitFetchedSubs;
    next();
  } catch (err) {
    logger.error("Error occurred while fetching title subs from ktuvit", {
      error: errorDetails(err),
      ktuvitID: req.title?.ktuvitID,
    });
    respondWithUpstreamError(res);
  }
};

const extractTitleInfo = async (req, res, next) => {
  const manager = req.ktuvitManager || ktuvit;
  const type = req.params.type;
  const [imdbID, season, episode] = deconstructImdbId(req.params.imdbId);

  if (!imdbIDRegex.test(imdbID)) {
    logger.info("Invalid imdb ID", { imdbID });
    exitEarlyWithEmptySubtitlesArray(res);
    return;
  }

  const extraArgs = extractExtraArgs(req.params?.query);

  try {
    logger.info("Requesting title's Ktuvit ID.", {
      type,
      imdbId: imdbID,
      season,
      episode,
    });
    const name = await fetchTitleNameFromCinemeta(type, imdbID);
    const ktuvitID = await manager.getKtuvitID({
      type: type,
      imdbId: imdbID,
      name,
    });
    logger.debug("Received title's Ktuvit ID.", { imdbID, ktuvitID });

    if (!ktuvitID) {
      exitEarlyWithEmptySubtitlesArray(res);
    } else {
      req.title = { type, imdbID, season, episode, ktuvitID, ...extraArgs };
      next();
    }
  } catch (err) {
    invalidateKtuvitManager(err, manager);
    logger.error("Unable to get title's ktuvit ID", {
      error: errorDetails(err),
      type,
      imdbID,
      season,
      episode,
    });
    respondWithUpstreamError(res);
  }
};

// Without a name, ktuvit-api looks it up on IMDb itself, so a Cinemeta failure
// only costs us that slower path rather than the whole request.
const fetchTitleNameFromCinemeta = async (type, imdbID) => {
  try {
    const name = await cinemeta.getTitleName(type, imdbID);
    if (!name) {
      logger.warn("Cinemeta returned no title name.", { imdbID });
    }
    return name;
  } catch (err) {
    logger.warn("Unable to get title name from Cinemeta.", {
      imdbID,
      error: err.message,
    });
    return undefined;
  }
};

const deconstructImdbId = (imdbParam) => {
  return imdbParam.split(":");
};

const extractExtraArgs = (query) => {
  if (!query) {
    return {};
  }
  const extraArgs = {};
  for (const arg of query.split("&")) {
    const [key, value] = arg.split("=");
    extraArgs[key] = value;
  }

  return extraArgs;
};

const fetchSubsFromKtuvit = async (title, manager) => {
  switch (title.type) {
    case type.MOVIE:
      logger.info("Requesting movie's subs list from Ktuvit.", {
        ktuvitID: title.ktuvitID,
      });
      return manager.getSubsIDsListMovie(title.ktuvitID);
    case type.SERIES:
      logger.info("Requesting episode's subs list from Ktuvit.", {
        ktuvitID: title.ktuvitID,
        season: title.season,
        episode: title.episode,
      });
      return manager.getSubsIDsListEpisode(
        title.ktuvitID,
        title.season,
        title.episode
      );
    default:
      logger.info("Unknown type found", { type: title.type });
      return [];
  }
};

const formatSubs = (req, res) => {
  // Definition for a Stremio sub file can found here: https://github.com/Stremio/stremio-addon-sdk/blob/master/docs/api/responses/subtitles.md
  const stremioSubs = { subtitles: [] };

  for (const ktuvitSub of req.ktuvitSubs) {
    stremioSubs.subtitles.push({
      // Sub's file name will serve as the ID as requested by users.
      id: `[KTUVIT]${ktuvitSub.subName}`,
      lang: "heb",
      url: config.get("enableLocalServerEncoding")
        ? LOCAL_SERVER_ENCODER_URL +
          formatSrtUrl(req.title.ktuvitID, ktuvitSub.id)
        : formatSrtUrl(req.title.ktuvitID, ktuvitSub.id),
    });
  }

  sortSubsByFilename(stremioSubs, req?.title?.filename);
  res.send(stremioSubs);
};

const formatSrtUrl = (ktuvitTitleId, ktuvitSubId) => {
  const PORT = config.get("PORT");
  const HTTP = config.get("ssl") ? "https" : "http";
  const HOSTNAME = config.get("HOSTNAME");

  // Production deployment is behind a proxy so I remove the useless port.
  const PRODUCTION = config.util.getEnv("NODE_ENV") === "production";
  const addonUrl =
    config.get("publicUrl").replace(/\/+$/, "") ||
    `${HTTP}://${HOSTNAME}${PRODUCTION ? "" : `:${PORT}`}`;

  const finalSrtRoute = `${addonUrl}/srt/${ktuvitTitleId}/${ktuvitSubId}.srt`;

  return finalSrtRoute;
};

const sortSubsByFilename = (stremioSubsArray, titleFilename) => {
  if (!titleFilename) {
    logger.debug("No filename was found. Returning unsorted subtitles array.");
    return;
  }

  stremioSubsArray.subtitles.sort((firstSub, secondSub) => {
    return (
      distance(titleFilename, firstSub.id.replace("[KTUVIT]", "")) -
      distance(titleFilename, secondSub.id.replace("[KTUVIT]", ""))
    );
  });
};

module.exports = {
  extractTitleInfo,
  fetchSubsMiddleware,
  formatSubs,
  initSubs,
};
