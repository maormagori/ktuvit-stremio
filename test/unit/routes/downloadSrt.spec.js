const assert = require("assert");
const sinon = require("sinon");
const proxyquire = require("proxyquire").noCallThru();

const srtWithText = (text) => `1\n00:00:01,000 --> 00:00:04,000\n${text}\n`;

const HEBREW_TEXT = "שלום עולם\nThis is a Hebrew subtitle line.";
const KTUVIT_ERROR_MESSAGE = "הבקשה לא נמצאה, נא לנסות להוריד את הקובץ בשנית";

describe("downloadSrtFromKtuvit", function () {
  let downloadSrtFromKtuvit;
  let initSrtDownloader;
  let mockKtuvit;
  let mockLogger;
  let res;

  const everythingLogged = () =>
    JSON.stringify([
      mockLogger.info.args,
      mockLogger.debug.args,
      mockLogger.error.args,
    ]);

  beforeEach(async function () {
    mockKtuvit = {
      downloadSubtitle: sinon.stub(),
    };

    mockLogger = {
      info: sinon.spy(),
      debug: sinon.spy(),
      error: sinon.spy(),
    };

    ({ initSrtDownloader, downloadSrtFromKtuvit } = proxyquire(
      "../../../routes/downloadSrt",
      {
        "../clients/ktuvit": {
          initKtuvitManager: async () => mockKtuvit,
          invalidateKtuvitManager: sinon.spy(),
        },
        "../common/logger": mockLogger,
      }
    ));

    await initSrtDownloader();

    res = {
      setHeader: sinon.spy(),
      end: sinon.spy(),
      status: sinon.stub().returnsThis(),
      send: sinon.spy(),
    };
  });

  it("should serve subtitle content as a UTF-8 buffer", function () {
    mockKtuvit.downloadSubtitle.callsFake((titleId, subId, cb) => {
      cb(srtWithText(HEBREW_TEXT));
      return Promise.resolve();
    });

    const req = { params: { ktuvitId: "TITLE123", subId: "SUB456" } };
    downloadSrtFromKtuvit(req, res);

    const [buffer] = res.end.firstCall.args;
    assert.ok(Buffer.isBuffer(buffer), "Response should be a Buffer");
    assert.strictEqual(
      buffer.toString("utf8"),
      srtWithText(HEBREW_TEXT),
      "Buffer should decode to the original string as UTF-8"
    );
  });

  it("should serve ISO-8859-8 decoded content as UTF-8", function () {
    const iso88598Decoded = "שבת שלום";
    mockKtuvit.downloadSubtitle.callsFake((titleId, subId, cb) => {
      cb(srtWithText(iso88598Decoded));
      return Promise.resolve();
    });

    const req = { params: { ktuvitId: "TITLE123", subId: "SUB456" } };
    downloadSrtFromKtuvit(req, res);

    const [buffer] = res.end.firstCall.args;
    assert.strictEqual(buffer.toString("utf8"), srtWithText(iso88598Decoded));
  });

  it("should set content-type header with utf-8 charset", function () {
    mockKtuvit.downloadSubtitle.callsFake((titleId, subId, cb) => {
      cb(srtWithText(""));
      return Promise.resolve();
    });

    const req = { params: { ktuvitId: "TITLE123", subId: "SUB456" } };
    downloadSrtFromKtuvit(req, res);

    assert.ok(
      res.setHeader.calledWith(
        "Content-Type",
        "application/x-subrip; charset=utf-8"
      )
    );
  });

  it("should reject a non-SRT response with a non-cacheable error instead of serving it as a subtitle", function () {
    mockKtuvit.downloadSubtitle.callsFake((titleId, subId, cb) => {
      // Ktuvit returns this when the download identifier is stale/invalid,
      // with an HTTP 200 status, so we can't rely on the transport layer to
      // catch it for us.
      cb(KTUVIT_ERROR_MESSAGE);
      return Promise.resolve();
    });

    const req = { params: { ktuvitId: "TITLE123", subId: "SUB456" } };
    downloadSrtFromKtuvit(req, res);

    assert.ok(res.setHeader.calledWith("Cache-Control", "no-store"));
    assert.ok(res.status.calledWith(502));
    assert.ok(res.send.called);
    assert.ok(
      res.end.notCalled,
      "Invalid content should never be sent as the response body"
    );
  });

  it("should reject with a non-cacheable error when the download callback reports an error", function () {
    mockKtuvit.downloadSubtitle.callsFake((titleId, subId, cb) => {
      cb(null, new Error("network failure"));
      return Promise.resolve();
    });

    const req = { params: { ktuvitId: "TITLE123", subId: "SUB456" } };
    downloadSrtFromKtuvit(req, res);

    assert.ok(res.setHeader.calledWith("Cache-Control", "no-store"));
    assert.ok(res.status.calledWith(502));
    assert.ok(res.end.notCalled);
  });

  it("should reject with a non-cacheable error when the initial request rejects", async function () {
    mockKtuvit.downloadSubtitle.callsFake(() => {
      return Promise.reject(new Error("could not obtain download identifier"));
    });

    const req = { params: { ktuvitId: "TITLE123", subId: "SUB456" } };
    downloadSrtFromKtuvit(req, res);

    // Let the rejected promise's .catch() handler run.
    await new Promise((resolve) => setImmediate(resolve));

    assert.ok(res.setHeader.calledWith("Cache-Control", "no-store"));
    assert.ok(res.status.calledWith(502));
    assert.ok(res.end.notCalled);
  });

  it("logs safe diagnostics for synchronous downloader failures", function () {
    mockKtuvit.downloadSubtitle.throws(
      Object.assign(new Error("Forbidden"), {
        status: 403,
        code: "EACCESS",
        request: { headers: { Cookie: "SECRET_CREDENTIAL" } },
        response: { text: "SECRET_CREDENTIAL" },
      })
    );
    downloadSrtFromKtuvit({ params: {} }, res);
    assert.ok(res.status.calledWith(502));
    assert.ok(!everythingLogged().includes("SECRET_CREDENTIAL"));
    assert.deepStrictEqual(mockLogger.error.firstCall.args[1].error, {
      message: "Forbidden",
      status: 403,
      code: "EACCESS",
    });
  });

  it("does not send a second response when a download rejects after its callback", async function () {
    mockKtuvit.downloadSubtitle.callsFake((title, sub, cb) => {
      cb(srtWithText(HEBREW_TEXT));
      return Promise.reject(new Error("late failure"));
    });
    downloadSrtFromKtuvit({ params: {} }, res);
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(res.end.calledOnce);
    assert.ok(res.send.notCalled);
  });

  it("does not send a second response for repeated callbacks", function () {
    mockKtuvit.downloadSubtitle.callsFake((title, sub, cb) => {
      cb(null, new Error("failed"));
      cb(srtWithText(HEBREW_TEXT));
    });
    downloadSrtFromKtuvit({ params: {} }, res);
    assert.ok(res.send.calledOnce);
    assert.ok(res.end.notCalled);
  });

  it("should log the arguments passed to the Ktuvit manager", function () {
    mockKtuvit.downloadSubtitle.callsFake((titleId, subId, cb) => {
      cb(srtWithText(HEBREW_TEXT));
      return Promise.resolve();
    });

    const req = { params: { ktuvitId: "TITLE123", subId: "SUB456" } };
    downloadSrtFromKtuvit(req, res);

    const infoLogged = JSON.stringify(mockLogger.info.args);
    for (const argument of ["TITLE123", "SUB456", "bytesAmountForDetection"]) {
      assert.ok(
        infoLogged.includes(argument),
        `${argument} should be logged at the info level, got: ${infoLogged}`
      );
    }
  });

  it("should log the served response's size at the debug level, not its content", function () {
    const srt = srtWithText(HEBREW_TEXT);
    mockKtuvit.downloadSubtitle.callsFake((titleId, subId, cb) => {
      cb(srt);
      return Promise.resolve();
    });

    const req = { params: { ktuvitId: "TITLE123", subId: "SUB456" } };
    downloadSrtFromKtuvit(req, res);

    const debugLogged = JSON.stringify(mockLogger.debug.args);

    assert.ok(
      debugLogged.includes(`"bytes":${Buffer.byteLength(srt)}`),
      `Served size should be logged at the debug level, got: ${debugLogged}`
    );

    for (const subtitleLine of HEBREW_TEXT.split("\n")) {
      assert.ok(
        !debugLogged.includes(subtitleLine),
        `Subtitle content should never be logged, found: ${subtitleLine}`
      );
    }
  });

  it("should log the request but never the SRT payload", function () {
    mockKtuvit.downloadSubtitle.callsFake((titleId, subId, cb) => {
      cb(srtWithText(HEBREW_TEXT));
      return Promise.resolve();
    });

    const req = { params: { ktuvitId: "TITLE123", subId: "SUB456" } };
    downloadSrtFromKtuvit(req, res);

    const logged = everythingLogged();
    for (const subtitleLine of HEBREW_TEXT.split("\n")) {
      assert.ok(
        !logged.includes(subtitleLine),
        `Subtitle content should never be logged, found: ${subtitleLine}`
      );
    }
  });

  it("should not log the payload of an invalid SRT response either", function () {
    mockKtuvit.downloadSubtitle.callsFake((titleId, subId, cb) => {
      cb(KTUVIT_ERROR_MESSAGE);
      return Promise.resolve();
    });

    const req = { params: { ktuvitId: "TITLE123", subId: "SUB456" } };
    downloadSrtFromKtuvit(req, res);

    const logged = everythingLogged();
    assert.ok(
      !logged.includes(KTUVIT_ERROR_MESSAGE),
      "Ktuvit's response body should never be logged"
    );
    assert.ok(
      mockLogger.error.called,
      "The failure itself should still be logged"
    );
  });
});
