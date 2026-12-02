const assert = require("assert");
const { errorDetails } = require("../../../common/errorDetails");

describe("errorDetails", function () {
  it("keeps useful diagnostics without copying HTTP client internals", function () {
    const error = Object.assign(new Error("IMDb lookup timed out"), {
      status: 504,
      code: "ETIMEDOUT",
      request: { headers: { Cookie: "SECRET" } },
      response: { headers: { "set-cookie": "SECRET" }, text: "SECRET" },
    });

    assert.deepStrictEqual(errorDetails(error), {
      message: "IMDb lookup timed out",
      status: 504,
      code: "ETIMEDOUT",
    });
  });

  it("ignores absent errors and nonprimitive diagnostic values", function () {
    assert.deepStrictEqual(errorDetails(), {});
    assert.deepStrictEqual(
      errorDetails({ message: { secret: true }, code: ["SECRET"] }),
      {}
    );
  });
});
