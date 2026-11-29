// What the edge's deploy relies on from outside its own code, each with the doc that promises it; anything not here is
// the world's free move, and the code has to be right without it.

export const promises = [
  {
    id: "r2-cors",
    says: "A bucket's CORS rules decide which origins may fetch and send its objects from a browser: a response to a request from an origin a rule allows carries Access-Control-Allow-Origin, and one from any other doesn't.",
    doc: "https://developers.cloudflare.com/r2/buckets/cors/",
    rulesOut: "a browser's fetch of a presigned link succeeding with no rule for its origin, or failing with one",
  },
];
