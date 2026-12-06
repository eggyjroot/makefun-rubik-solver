// Rubik solver glue: facelet parsing + WASM search core allocation.
import { readFileSync, existsSync, readdirSync, mkdirSync, writeFileSync } from "node:fs";
import { inflateSync } from "node:zlib";
import { join } from "node:path";

interface Cubie { cp: number[]; co: number[]; ep: number[]; eo: number[]; }

function identityCubie(): Cubie {
  return {
    cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: new Array(12).fill(0),
  };
}
function cubieInverse(c: Cubie): Cubie {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) cp[c.cp[i]] = i;
  for (let i = 0; i < 8; i++) co[i] = (3 - c.co[cp[i]]) % 3;
  for (let i = 0; i < 12; i++) ep[c.ep[i]] = i;
  for (let i = 0; i < 12; i++) eo[i] = c.eo[ep[i]];
  return { cp, co, ep, eo };
}
function invertSolution(moves: number[]): number[] {
  const out: number[] = [];
  for (let i = moves.length - 1; i >= 0; i--) {
    const m = moves[i];
    const p = (m % 3) + 1;
    out.push(((m / 3) | 0) * 3 + (p === 2 ? 1 : 3 - p));
  }
  return out;
}
const FACE_NAME = ["U", "R", "F", "D", "L", "B"];
function moveName(m: number): string {
  const p = (m % 3) + 1;
  return FACE_NAME[(m / 3) | 0] + (p === 2 ? "2" : p === 3 ? "'" : "");
}

const CORNER_FACELET: number[][] = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const EDGE_FACELET: number[][] = [
  [5, 10], [7, 19], [3, 37], [1, 46],
  [32, 16], [28, 25], [30, 43], [34, 52],
  [23, 12], [21, 41], [50, 39], [48, 14],
];
const CORNER_COLORS: string[][] = [
  ["U", "R", "F"], ["U", "F", "L"], ["U", "L", "B"], ["U", "B", "R"],
  ["D", "F", "R"], ["D", "L", "F"], ["D", "B", "L"], ["D", "R", "B"],
];
const EDGE_COLORS: string[][] = [
  ["U", "R"], ["U", "F"], ["U", "L"], ["U", "B"],
  ["D", "R"], ["D", "F"], ["D", "L"], ["D", "B"],
  ["F", "R"], ["F", "L"], ["B", "L"], ["B", "R"],
];

function permParity(p: number[]): number {
  let inv = 0;
  for (let i = 0; i < p.length; i++) {
    for (let j = i + 1; j < p.length; j++) if (p[j] < p[i]) inv++;
  }
  return inv % 2;
}
function validateCubie(c: Cubie): void {
  const seenC = new Set(c.cp), seenE = new Set(c.ep);
  if (seenC.size !== 8 || seenE.size !== 12) throw new Error("unsolvable cube: duplicate cubie");
  if (c.co.reduce((a, b) => a + b, 0) % 3 !== 0) throw new Error("unsolvable cube: corner twist");
  if (c.eo.reduce((a, b) => a + b, 0) % 2 !== 0) throw new Error("unsolvable cube: edge flip");
  if (permParity(c.cp) !== permParity(c.ep)) throw new Error("unsolvable cube: parity");
}
function faceletToCubie(raw: string): Cubie {
  const s = raw.toUpperCase().replace(/[^URFDLB]/g, "");
  if (s.length !== 54) throw new Error(`facelet string must have 54 stickers, got ${s.length}`);
  const centers = [s[4], s[13], s[22], s[31], s[40], s[49]];
  if (new Set(centers).size !== 6) throw new Error("invalid cube: duplicate centers");
  const faces = ["U", "R", "F", "D", "L", "B"];
  const map = new Map<string, string>();
  centers.forEach((c, i) => map.set(c, faces[i]));
  const f = [...s].map((ch) => map.get(ch) ?? ch);
  const cubie = identityCubie();
  for (let i = 0; i < 8; i++) {
    const cols = CORNER_FACELET[i].map((idx) => f[idx]);
    const set = [...cols].sort().join("");
    const c = CORNER_COLORS.findIndex((cc) => [...cc].sort().join("") === set);
    if (c < 0) throw new Error(`invalid corner at position ${i}: ${cols.join("")}`);
    cubie.cp[i] = c;
    cubie.co[i] = cols.findIndex((col) => col === "U" || col === "D");
  }
  for (let i = 0; i < 12; i++) {
    const cols = EDGE_FACELET[i].map((idx) => f[idx]);
    const set = [...cols].sort().join("");
    const e = EDGE_COLORS.findIndex((cc) => [...cc].sort().join("") === set);
    if (e < 0) throw new Error(`invalid edge at position ${i}: ${cols.join("")}`);
    cubie.ep[i] = e;
    const primary = e < 8 ? ["U", "D"] : ["F", "B"];
    cubie.eo[i] = primary.includes(cols[0]) ? 0 : 1;
  }
  validateCubie(cubie);
  return cubie;
}

// WASM core ------------------------------------------------------------------
const WASM_B64 = "eNq9e1uMXEd22Km6z77Vj5oHh+Q0H+feaolDURRFSqJ29VhNjZbU7GjE1YNav2SblDjaZXeTo5lpMlYgTI+xXlmOBURGHl7Ya0OA7WwC8GOTfFjGClgigRcLZLFQ8mHsx24gAwIiIIpXjoNgExBgck7d2327Z8hlbDgEeu49VadOnTpV51mXcH7jkgAA8Vti+hyI/jnZ74v+OYBzog/nvH6/D+f8Pj8EdYT9voOoS/TpsQnngrzRPXMqm+f8zeH44VjRPyc2HQ6cizf7BcWoeJM14a1cvhqcf3l1vQeB95mHRRwCeB7kf+hfRfpSSkH/QkiU7we+EJFflV6t3tAT0eSUkIEnQIRf99t9YT8C1Rf2b/nn4+jvMPj2f/p/b5TH/nwE/79m+lv+EX8fQr3+e9VbY0Z/Iveq106cWb2wsvHixsoF8OsbvfO9s2cXL/aeXL1yuQdBdWOl90Jv9TXbW165DGG8sdJ7cWPl7FmIoleuvLzybG8d4nBjtUsvlcrlAaWEMJ898eT510BFGyu9Z1YvrEA1+QfnNyyd6pULUKvSXM+eYHgD6orAp467eRsMPXPx8lPHlxdAJ68d7z298voGzTJBwJfOdxmYjF473nvh4j9cgan4le7K+fVnj5+FXfnriSdhd/F6FvZE/Hr2LOwNifXlBUD/4uWLPbiXFnn27KnL51/urlyAo8HGavfqCpwML61cWl1/XUIsHq6Kl5J/evnh7woR9hHsJzdv3vSe9uft9d12a4/9C7AHNIBCsLqdSXtjtDu1+6nXPGGesH4781HaqbZ9bc36nSxqZ/IJyAKre7ZBjRkNxAAleh1786bXtltbb6xZfTXz0MNgsTkPFhb9efTyF1BKoWw9gdFJCegTUWnhpKRp4KSMUaI4KasoEU5Kjb7VbdUFhFP+vK1aT4uUGQcaDW4guIHCLQTlVVrLBzN2a7edsp/llQqUvUxYoQXNhuKGAgSUTIQePgJNGyOoE0KQzG7evPlETueDvfYB+1guMa+Xga1okQkLCERHKB/MMfozr0JAaJ1VFebtqVZLRWCCOenT8wQ9fTCTDuuCe3yeujwLT1HXBP05RX8eoD8R9VXccLu1tSXVfYACwU535qS23tUv+vP2nVli8MdgDzsOUViv10b5sAfKCNH35tENXvTnTYSw0NfTCFa0U6gKpdQxJjknYysH9Gbtfw3sdXAE56SPwkqieVKCeqBEUxDNXY6moY3o6xkT09r1THkOMz5mejsfX/rZvFpIYScy4yyUyR7dcXkf7rC8OQnqiJDEhLQRnVkaKtt6Fj3rdduph5LoSqKL3hBXjeGK3jbcb0iROORqGdnGZ0g16GfFaX8eZRoH6Fnp3isByjRRih5Ehih6qkxZWVj2+xYCK1LhzaNP8DwKVOh3uuhb0c78S6lgZEECFBhbecafzwcElmSNAmMMOl0MaECQD1Ao2jyiYr3hiNB6bkQFw04XQxoRjo9IrD8cEVnfjUgw6nQxohFRaYQ6nO9RNd+gd5r2v4O9Z4f9WRIBiVHYeJHIkyD1bBb0Uom+/TC2EYqOPoABsvw7axc73Xbqk3VaTz0UJDgnC1/9eyGivglsrJupNIHdp/elngms1vtTYQJ90OxpHwXIfNmn8bbaW0dhd/fWs8D+2d/8+K9f72ak5bWrG2QrGmt0NE2CkLOahRic9udNA4HIVKXC0Pafos23ol0M4VMdm1mU9ideF0WbpwSzF71yAy90qckTxstNRS/oLzbVdwUgME2PjoxvAT09Q/uOkp9s7Tp6JqBpCxSRo3gDFJmj+GMoRK/jsIggocgCRQ5Q3AS+hZwSExd6RvE4T88oOsOu3+uM8sd46kWnSwKDJVaPwHrdLNQHUJ72+wh8yvQB9E4HFhS3EIaV1Oi7xnkMGooPcBqwWPvq16UIiazHx8VolNbrodfOYj3rzGQaGYGe0RjpWT1jJHrmML2bwxjr2bb1VvVMrndEkzWMNNiQFla76LeziGlVyT6Y59E3Cj2m9Rz6Zo7ezRxR3HDLbqd+TigomCKfgkE7E0ZgwEMPozDSvZcWxLqXTw40eUhjnseQx8yhMM+5d5ZWGo5Zd1Eyfz/2x8yfIOv+qAD126LYCX/JnzfH0Ud/hHOElAd00oAXAWTBfNY+DPSBzL+UAfrdjtM6xsSg0zbHEYg3j42fFZ1Fpg70I3vAnUw/YNrM/FzB/JDzfyPs0RLjbZSPAKi7tyN+cwzxKEDJF5SF8Z92EMYxAeovyUAgee80pkecRRYwsrDczEJkBxFi3LY3BUYYdm4oUMinXN9tRRqZpgWSHRlArNCxrmQsxoppoq9nMx/hUhqij7BKE6CvD1F3gh6G3VShh3E3rVpIQzrCGC5xoCUwRNXWcwhdlBhita3n6EAfsjdZvwOMMbE3xZq+GyM3YUQTYkz6ODwZLODv8BIlLTGgR5yRYvu8RA/ZansY8BJ99NwSJakxL9GnJZKrJ7Vw/IUZK0uI0jTp7GeeW1SMAr1uWrHAxybXc0l6jJW2nsuiwQIkRhjnC/AdOZ+IYUQLGKoDL+DeW8VDPxiLhw57oH53n5zuy01vHpUNaW3Ket1UEE/2w2lU+kBat9d38Uto353hl8hWbaCF9azUMk1GoOpAje31qrNZoA+kFYKALVbquXcyVKm070xgYCsOq0ZQjuW7d8aKyXdh3YrTTaxgvYkhSSXCCrcnOsXEgp5NK5hYoWdTDxMr9WxKcqvRPmNVp1hlnBpWGcfHKuPEyl6v2tjR0lkqjWbxoGxjoGcspJ6FtOLNk8snCVXQI9akrXSpqUuKegBrp/3+kPvCAPdHMZ1xjrmvmXpY4bNPu0b2LZ/UG7Fwg7nJytl360yIheURlAsrcO+5SLemsWLDQqRb00OR8nsu0mAgUq8kUo/bhyL1cpEG/28ifbduq46WzjKZOwMgK40VtsxAvMicSye9AaND6eU4Zbmd0jMluXH8ktGJF9pQTNTm+MegIhSVS1BymPnbE4scQoIRacQnPORYTDiDHbHaeKtZSBuAYTsl1+5dSp1xzoOkyEbWo3O92mFPOIi/J2l/ICfIbkyiMKJwZhQR6ln2ouHAiw6DL/M5lHayi9A20oJuUt64plulqL0U4g5WtKXHV5RsX5EcW5HctiIyIfKWa6kO15I72cFa5mgtG6MLeXxkIfvubCE/Ic3KF0Hm3beQxsRBblt8ti11Wqr1U4/jF1hyOUInrXnEbUICoPZFrHEAjt7i+imOuAP2FonzFiEmnS6d6naWXMq9KhldkhgNTGvMZZ1pY41TJ0jplzjqHtaWcsIJ+242CwnWEDrd3HVfShNHOOmk4LgcRkvsRGIrsE5Or7eexqNhUNVlRIRR7a3xVtD0btm5BwJiUM9i9XTTTZCHYxghGde4TeGnyFjswjWSr6gSXB1JHH/mZtNWj+7x/SN7vP8OD+u3Oa2SNjbCgr5rwEBCDLyjENjH7KhCoVOh7ZzsR2kTx4k+uJ2PO9fO7aQfGy5yJ9J3skQjbGxjPWOErdgKPxOb8FNZVVK4nUUwshnhrTbj0O1FsBOfexyXPvFX2giWC+VVo6WKQb+f99u4nYVGkPLzQdsJ9++yon3DFeVmzTlhR8N3aW5EG8n1gk4W9lIfA0p2PZfshuiRSuXJLqW+/liyG9xeUj/xzOfM/XbS/pVnntWHCX68gL+oD9s9Zr/ZZxML5gxDh3LoGX3Y7LeJWdb3mMfspHla30PmjNW+qNDU0OcizlDncyuXsJWrDAYUMvT1gYw8E7PHPokSPWE9lB2UVp5uttlAxB4ZjWJUrA8gnOaAJY90Yw47Xa4/mNvULCyAnjZTFmxDz+S8CGdxR6BoBBJW8IyTXBhyXTR9l3vD8QY53gC5ndfENWoyznXUHGpE/ExQ8JMcQsObxwYvzezHgE5Ho63n0ilzCJMBRCenWkCZdw3VNZy6trD1bbn5xsKezTfSafTsX0IXp/JqBSr7p+/L7sZGVsNaUbaAtXTCAjkVSXs1oY9ku3D6Obb35Bpw1wK8UAOcyGsWhM8yrZ3izZ3AaZImTmAFG3oWJwnP75GeUGYzpWdQoo+K9IZSiEEqqbBBzwYT0/Sq+TVkxxchFZEo7yKC6WSubYF5KqMcjQ6Gq+hlwMrd57ILpSdWFLtht2ISPdV76TS+R6XJxG5d/w62HXxSgmnYrU//cdy28AgAB/PD7bVbMYZW9rjoshUvNwcbSRkDOcPQeVmKIGezyN48uGYnu2kNI1u9am82GPIxsruv0ls8iG7JPptHsYK1dp5rmkfQx0oBUanJfBbjUguVnapF2SnCqFR2ImNR5/0jl50XnyKsnuZNrNMmRrZ/uuYcZzHIuX3axHwUVlke6LU5IH8EYCDjCMXy4NBHVvRYrpHrHWDVFwcZ9V/VbcDJV0QJNWfVddqfBACj1CVlWB3YQVWOcRPOgfNKg0SRhqMJguL0bVh7VnnhV3HtedrBoxHxYEheVh5HcYX4F9RLwuujtAGViFLfRCj0EQRWBlNxhUaLl7LQFaUoMMbVJQrTKRFfavrzhEUpv2oow/Gonh40/YWQsi830dk7gf46ynU6PddQXEO/rLkhStZcv9BcUWhuqeAIXHCU8xiaGoI+kkXP+fNmiqosLCvbJ9vitBeG2uuMv+diJc/sRiDzGdjGGuUmesbsJ1tM/kjPpb45hGIAiaGv0nODyvb/iqXqe5vonXJ1bVrWKRfGcbwYkMx3I5iHXAGo7IOCVt2KhrLQUOaYFe3WMXPBHDOvdNjrte6jDqq9L3GpnwzHtVxeUJLXgvfmG9nkwr/+mx//dWUzm8CJhf2/+bUFWu5Xv5mF+ghOPuf3zT3kwdE742qFRFntQCudyGUP22QfYliSfciynzA1DPWRbMrJPtSzaeRkH+GUk304lH2YpyAuX7H+FaSVEStFwFtIyzMPuSpiOdjlSwMM9DEnNfYMHDKEFIJ00zrvVdrgTUr1IIYofKTQB7Ia5XixFSlILuIu1jjeJ6d5ugb2eoU8KT18fYDS1HcTbng3oYZFkl0NaLSS8winamA+Y14lz1UYqqxivoIC6wM4sXu6RVH7YfNlFNgY9Cm7p4sV10ulILnUzCTnD0s1wAq7tGR0cyq8Ock2l7aTYkzkijE1VIyq25xqsTnbFKPqNqdq/SsDVoTCEKM2uwLzZBsTVFb31slcLiC0yY7bgGFnPGrtDOw85ebBKYzNy6fXmtQcUjwT5hEjLPl9YxCIrujkVhvlkjudeU8WU4cxFMsUOO7aU3QcvwWJ4nIur++pUvA3UESqeJXw5yTYg2v5uqR5khpSYR6iMoZZYCcibXAl89lMU/yIwuqrKGkUZ4u+9S6xbdb3k7o2lBXmPuM13ZEu67lTYUlKfCs9Baen8+Ye2ijOMumVLw+qQtFNH07q6UGbsqA+L0VfbPLlX05UoiwTZfv9PLsJZ4ypuuuuKCllmaErsT+qyKgvN80psj+nzHkEe3+3zTVXv7hlCumiInesPaqUuqsmn6JvriINom8qeQcUfZcK5pJjej+P611S4heEpY0H2xF3sriXRu4mi+JdqgNR4bN0k+VhtD5yuWg+g4L0yM/1yDyMQQmmmqHHegXtzDMPcELdekAZvvhuW9lZ9ucbSvbtJDV1rGgbsAeWmmxV+JjexQdOz1rvUmD7Cv1rGJDhLClmBX1WTFEoZlAopkRZUkzJilkxNZT6SJY4xaQqmucU08PEKaYcKmbuaFgxbZ+KAlcwXKqJWaoic7n9WKtuKM65M1GkFC5uX0NWKQ5Rgkn5EHlmF3r6CFaeb2aOC0OB7GzOkAOIIznrTG7eIpbYlAtj0aPcWrT1odHUj/GYd6ls38QFITGbv0sSP78GKFUqlTnWesVC677Wy3SKMHR3vQHSxxN9C6SIWNHH08D4GJg6n3QqS84UzsBQlGYsBo4j4k/P5sX2Emf1qjfUZnOfP28oAWhNKKYuSI9IAIvMniBOF3PLRYV+qWeU7VdHb6rHBjpMvtYjZEW3IXSdVV2kLT2zRgtrVRUDFFhw0D0sDHHpwadLhSZn3NLJg0+33ze76VAF5i56KC4E8km+e3iSqap5Ka+85u10B2W9Va53UvXa+qtZ5HpZBXkIVbbzICZAUAH3BnmLSmHk2r/kuzNh+DMY0YKBReYI9iQC0RgLjQyYs8scBHlKKfWPlNRkpDzSVVvHoJPGppo27MdRqyr7fMlB99OSE4WoSBRKIUuDQxaTcErDlizByN1Ph8X9dOLup8NhmhAO7qeBr6Ol06TQ7EVRbojIQy41eUK6n05DjG14xoJpNbOa3zdHMdBHFv7ZT//V//7dP/3Pv/+H/U26OVzyN81dbDz1LMV2wQIo9EohnnrzjYWfeJtv5Fo6tfnG17IZnGHt/LP/8E/+y3/8b79z7Tv9TW7D3/xaNkM6K776TdrWNJEcHWNMOVrNn8cZTDC2B/V97FDA7EFvwDzd5zXppovtYRnd0B0CBh0OMQ4uNd1wwjBA+xCZCBN9BGee4/ifUsEKZQl1jM/4fbrL6hCBisVVrHeWczWZJ3War9LmGkpxW5Nm0pxecjtO7E2kExhSXfRUTQT0PYM+4XafWqRiBR4Ef5PddBIFPaa4jse5/2Q33TWIAUP2N+NRn0A/j/rEeNQndoz66FuDgQ6Sj5bzsm8eRZrd69LNuhxEd3XzCEqcGsA6T2slTg+jRT6v6o6+p6iiGvueonqb7ynqfDwrw+8pdLmBgmk1+j1F7MJOA2YJJe4aBqn5ZyBVKhVi1Z0S0VmugfkCKupCsGGvTSGebA8ixaq5t00lHlZLXibFi0ew2kYyi5o/JtnFrTsHh+Etg0PXk1U4OAwpd75FcBjeIjgc2qWxQJHPigsUQxQ7BYpg7uVAUZLiIpgjvDWe1VfswbWsomcWIN09qItyBXTGLNKNHqWNxVICuiGjOzTjbv9cL39osJtcM1xbkG+++Rvp7rJFPOo+TgLcremi7ObBNfoEgwstZPeuoueiVM/uuoKgH8jVZbhAUttGq9pQZgInTlvAWnNMzTMwVVNFWGqOKrypYoOsSKNVVeqfCyH6pnWKqYe0eVE7jU3kVhJR2n6wm9feBvGQzOOhjY1MoCgOuVjLihJDXmCQZDo8up+kSgSuYsTqR9f/i+t5gSHeXmCgppuJrA58xHajQjHemJ+o7FxQiljvokLvYqw4vYsKvYud3kVDvYt29hPRuJ+o8KcQTZ6Q/URkWv4mQitD0UpRthC91kEMWgdYmtdu5w28N98gh5FOoe8+xpgymUkNmoPmAO2BfrChKJRdJks9MPbEQYSVxSaGhbEfG2cAw+HmP9hQyrT8+bw9j40rJjIH3Habg/Zg1yBtt8lygZp0uN0xxqXtjvURnHLbHevZLLZ4CX3yEzFtdiWvTjTILUykVYwoyuGTRld5Qx9AbWaCa3w7su/Y1A8qqnKE5Aqo0B45V9FwrkI7VzHhXMXkTq4iKLuKYNRVBOOuIrgzV9HYwVXU2FUMiwj1gauYGLTFfGSTO3IVCpMxV6Fu4ypqfELjoauolxsSBExGXYWfuwpyFJMFg2lSPmzJwM0AKnfYyGcIZb7g+kacRkSVXtnLFDmNGvLyMR46DUVFh+1OIyKnEY07jcotnUalqCiEt6ko5CQGTiPiL4h+ptOICqdRKTuNyjanEW5zGjE7jentTiMedRph7jQC4z5wy50Gxd7TlMwVTmN61GmEzmlM395p0JYWnuOhbZ7jjlRN/WEg477YtB9B6wHzAn/+jdA6baE1aaFFF3J8i79jBnBiWwYQEB1Q+Qeqfv6BapB/oOrRB6qc+ZSE9iCCCfijfv4icAaBmsbojgzBxGEMpZeMSM8CJnpa9pFuHOlQeqyF8o60MKI6+YgWRrfRQp+VzhtqYVBuKMqDhRamYD5vxWmW6RqngnTvGXIS/EBgPm/lsI/0MXSf0eappDJAXi4/tnKet7oFtobsnM800xiLnDJeZox8gjzPfsh4FCqiWK4NMj5JRrtoZhNKFxrFKaJerFCNPGqBCngH6kyazQaCgTNrNRjMA+V5bH05L1amwJQoQbQfuQJEY7ClnGHSUaIjtS2hVF9NwF5rtp7Ir7fe4ZvNlh4FD+fgDx2oRsG5HKwyJEYgOQI9PwI9NwIdt1UbamG/+2+lFVq2PpfDW+86+PEc/sGfA8P3F/0/2MPw/jH4UA5/KhjcV3T/i3sZfsxWbaSF/fPf+nf0taJsPZs3bH36OMNfLOBv/Y7khotFw1uPMnxmDH6mgL/t8JfH4KeLG0QiSCtums/NSb/1qHmcHo+Y++nxWbOfHl8xh+jxZbOPHq+ax+ixZJ6lx6z5Ij32motz0p81Zwj4jHmGHg+bZXp8wTxNjz1GM4YiYHFkS2dzSN8S2BrBuz4CbXk7QyRgWp0YgltbI+Cnj490fuvQ7UCvgGiWd2V5zg+hgGKeZIt5bz1VyJwaSOgr5ilafGJW6NHIRyMjn8yhOYbuHum7awR6aATazbeG2msVXwMQyD2VEWm1ZswMzXreau21jo72nRtZVutXzTneql+lv3nXt1iurV8ZBX95FHxpFPwl8ys0ZWh+mcm9RMC95pfocSTH/NQx8Iuj4C+Mgj8/Cv6c+UUiYcwvMNmfJ+BJ83P0WOBrV+21dg2l4QbF4w3+cHcmeXdsMXZ6HPWeoqc23jM1YjUeHIG+NAK9aL7E3L5Ykqnb62BkP08o9T/rL4F9O1biMbBfj9U99N9pW/RfavOfBIAQAPYAwK8BwAcS4FtTAFt/APb7sRL3gv1hrHb5APTNOKDvfkSiAvaGw3irovaLnAiUCA/f7bUKY75XGdJ6x3e/PcyC/ZHD+LiiAkfL3qioihjwat9OGOHryZDEp7775STeT3id30vUURozN8ZOBQASAFAAQBRqABAxJXvD0X5LDWk/G7jfHI+y15QSb4B9T6mvEL1zJRnS7yYlPGPvt2u7mf8rv4/DYK9VndSqQ7auB+53zsnoR/8X4xrYj6uqRkPfGYprq+aahrPar9cc8+WJchltY6zcXvRBidz4exnHMf923e1Xfcj8a6H7vcOn0L5fV/IxAfZ7dbWLxqIYzuGe9tO6OwM5+FZDxYNZ7Tcaqjo653sNVRlyZz9oqCBf+0cN5Tuc/9FwJ4zIaVUtLwDsH+txku9rFQ935AM9MsEnuqB6Q7sTNFE6QZH70bIWwV6bcKt9b+KWq/3RhBJEdUJNl+VdkukkI3xjUk2M8O2Gvz9ZcPP9ySGF0QV+MsC5USICw3Pz7lRZxO9Njax+aiDPT6Z4vT+dKh3N2P3y9X5jmjH+5fTQOBQsyZF3+32H+cPpIa37E/fLNfuGw3hrl8IyrfL5LmnNLqc1u0q2JnG/wtY4jI937Wy3vNxABGDfnnGHeKZkdBL3K4yOw/jejDI0dh8AfAEuw1U4D124CBcAoQsrcBm+DD34CthPZthI/XRGHSX8uwFgkzFfhmNwHtZhHc7D6/AyXIFX4VVYgXW4D3qwAfbabh753m51TObmzUIXurAKr8B56MFFWIXLgNCDVVjleYnel2EF7Cdu7E93q7to7IGRWdehB8dgA3pwBV4ezLZHiZfAvrfHndZF2HZaP9xzq0P2G3uLQ/b2Xie/vUP5zVfdjyhOgn1/rzPae3eSB/HkVvZKSTY5hzfcyLdm1RGZuzWS/AVYgV8DhFW4Aj1+vgrIIy87Wbw/62YsjRvO2IPX4TVYgQs7zDfrDmFTpTRu9hY7x9j/B2hKLM8=";

const wasmBytes = inflateSync(Buffer.from(WASM_B64, "base64"));
const wasmModule = new WebAssembly.Module(wasmBytes);
const wasm = new WebAssembly.Instance(wasmModule, {
  env: {
    abort: (_m: number, _f: number, line: number, col: number) => {
      throw new Error(`wasm abort at ${line}:${col}`);
    },
  },
}).exports as any;

const tInit0 = Date.now();
wasm.init();
const initMs = Date.now() - tInit0;
if (process.env.P2CAP) wasm.setP2Cap(parseInt(process.env.P2CAP));

function solveWasm(cubie: Cubie, budget: number, incumbent: number[] | null): { moves: number[]; nodes: number } | null {
  const mem = new Int32Array(wasm.memory.buffer);
  const cubeOff = wasm.cubePtr() / 4;
  const solOff = wasm.solPtr() / 4;
  for (let i = 0; i < 8; i++) { mem[cubeOff + i] = cubie.cp[i]; mem[cubeOff + 8 + i] = cubie.co[i]; }
  for (let i = 0; i < 12; i++) { mem[cubeOff + 16 + i] = cubie.ep[i]; mem[cubeOff + 28 + i] = cubie.eo[i]; }
  if (incumbent) for (let i = 0; i < incumbent.length; i++) mem[solOff + i] = incumbent[i];
  const len = wasm.solve(budget, incumbent ? incumbent.length : 0);
  const nodes = wasm.nodesUsed();
  if (len < 0) return null;
  const mem2 = new Int32Array(wasm.memory.buffer);
  const moves: number[] = [];
  for (let i = 0; i < len; i++) moves.push(mem2[solOff + i]);
  return { moves, nodes };
}

function solveSet(cubies: Cubie[]): number[][] {
  const pool = process.env.POOLNODES ? parseInt(process.env.POOLNODES) : 35000000;
  const pass1Budget = process.env.PASS1 ? parseInt(process.env.PASS1) : 300000;
  wasm.setP2Cap(process.env.P2CAP ? parseInt(process.env.P2CAP) : 800);
  wasm.setTTEnabled(0);
  const solutions: number[][] = new Array(cubies.length);
  let used = 0;
  for (let i = 0; i < cubies.length; i++) {
    let r = solveWasm(cubies[i], pass1Budget, null);
    used += wasm.nodesUsed();
    let b = pass1Budget;
    while (!r) {
      b *= 4;
      r = solveWasm(cubies[i], b, null);
      used += wasm.nodesUsed();
    }
    solutions[i] = r.moves;
    const inv = process.env.NOINV ? null : solveWasm(cubieInverse(cubies[i]), pass1Budget, invertSolution(r.moves));
    if (!process.env.NOINV) used += wasm.nodesUsed();
    if (inv) {
      const invMoves = invertSolution(inv.moves);
      if (invMoves.length < solutions[i].length) solutions[i] = invMoves;
    }
  }
  if (process.env.RUBIK_DEBUG) {
    console.error(JSON.stringify({ pass1Used: used, p2nodes: wasm.p2NodesUsed(), lens: solutions.map((x) => x.length) }));
  }
  if (process.env.DIAGBB) {
    const bbBudget = parseInt(process.env.DIAGBB);
    wasm.setMode(process.env.MODE ? parseInt(process.env.MODE) : 1);
    wasm.setP2Cap(200000);
    wasm.setTTEnabled(0);
    for (let i = 0; i < cubies.length; i++) {
      wasm.clearP1T();
      const ab0 = wasm.statP2Aborts();
      const g0 = wasm.statG1Count();
      const r = solveWasm(cubies[i], bbBudget, solutions[i]);
      console.error(JSON.stringify({
        cube: i, before: solutions[i].length, after: r ? r.moves.length : -1,
        nodes: r ? r.nodes : -1, aborted: wasm.wasAborted(),
        p2Aborts: wasm.statP2Aborts() - ab0, g1: wasm.statG1Count() - g0,
      }));
      if (r && r.moves.length < solutions[i].length) solutions[i] = r.moves;
    }
    return solutions;
  }
  // B&B racing with per-cube phase-1 TT snapshots. Phase-2 caches stay
  // global across cubes (keyed by phase-2 state only, cube-independent).
  let remaining = pool - used;
  wasm.setMode(1);
  wasm.setTTEnabled(1);
  wasm.setP2Cap(process.env.BBCAP ? parseInt(process.env.BBCAP) : 200000);
  const gainPerMove = (len: number) => (1600 * 225) / (len * len * len);
  const pImp = (len: number) =>
    len >= 22 ? 0.98 : len === 21 ? 0.95 : len === 20 ? 0.85 : len === 19 ? 0.68 :
    len === 18 ? 0.5 : len === 17 ? 0.3 : len === 16 ? 0.08 : 0;
  const prio = (i: number, boosted: boolean) =>
    gainPerMove(solutions[i].length) * pImp(solutions[i].length) * (boosted ? 1.4 : 1);
  const ttSize: number = wasm.p1tSize();
  const snapshots = new Map<number, { keys: BigInt64Array; vals: Int32Array }>();
  const saveTT = (i: number) => {
    const buf = wasm.memory.buffer;
    snapshots.set(i, {
      keys: new BigInt64Array(buf, wasm.p1tKeysPtr(), ttSize).slice(),
      vals: new Int32Array(buf, wasm.p1tValsPtr(), ttSize).slice(),
    });
  };
  const restoreTT = (i: number) => {
    const snap = snapshots.get(i);
    if (!snap) { wasm.clearP1T(); return; }
    const buf = wasm.memory.buffer;
    new BigInt64Array(buf, wasm.p1tKeysPtr(), ttSize).set(snap.keys);
    new Int32Array(buf, wasm.p1tValsPtr(), ttSize).set(snap.vals);
  };
  const rounds = (process.env.ROUNDS ?? "2000000,11000000,14000000")
    .split(",").map((x) => parseInt(x));
  const widths = (process.env.WIDTHS ?? "5,4,3").split(",").map((x) => parseInt(x));
  const cumNodes = new Array(cubies.length).fill(0);
  let active = cubies.map((_, i) => i).filter((i) => solutions[i].length >= 16)
    .sort((a, b) => prio(b, false) - prio(a, false) || a - b);
  for (let ri = 0; ri < rounds.length; ri++) {
    const cap = rounds[ri];
    if (active.length === 0 || remaining < 500000) break;
    const width = widths[Math.min(ri, widths.length - 1)];
    const eligible = ri === rounds.length - 1 ? active.filter((i) => cumNodes[i] >= 4000000) : active;
    const roundCubes = eligible.slice(0, width);
    const rest = active.filter((i) => !roundCubes.includes(i));
    const next: { i: number; p: number }[] = [];
    for (const i of rest) next.push({ i, p: prio(i, false) * 1.5 });
    for (let ci = 0; ci < roundCubes.length; ci++) {
      const i = roundCubes[ci];
      if (remaining < 500000) { next.push({ i, p: prio(i, false) * 1.5 }); continue; }
      let reserve = 0;
      if (ri < rounds.length - 1) reserve = 2000000;
      else {
        let later = 0;
        for (let k = ci + 1; k < roundCubes.length; k++) if (solutions[roundCubes[k]].length >= 18) later++;
        reserve = 500000 * later;
      }
      const budget = Math.min(cap, remaining - reserve);
      if (budget < 500000) { next.push({ i, p: prio(i, false) * 1.5 }); continue; }
      restoreTT(i);
      wasm.setStopAtLen(solutions[i].length - 1);
      const g0 = wasm.statG1Count();
      const ab0 = wasm.statP2Aborts();
      const r = solveWasm(cubies[i], budget, solutions[i]);
      const g1lb = wasm.statMinG1LB();
      saveTT(i);
      if (!r) { next.push({ i, p: prio(i, false) * 1.5 }); continue; }
      remaining -= r.nodes;
      cumNodes[i] += r.nodes;
      const improved = r.moves.length < solutions[i].length;
      if (improved) solutions[i] = r.moves;
      const proven = wasm.wasAborted() === 0;
      if (process.env.RUBIK_DEBUG) {
        console.error(JSON.stringify({
          round: cap, cube: i, nodes: r.nodes, len: solutions[i].length,
          improved, proven, g1: wasm.statG1Count() - g0, g1lb,
          p2Aborts: wasm.statP2Aborts() - ab0, remaining,
        }));
      }
      if (!proven) {
        const g1rate = r.nodes > 0 ? (wasm.statG1Count() - g0) / r.nodes : 0;
        const factor = 1.5 + Math.min(0.3, g1rate);
        const p = improved && ri === 0
          ? 500 - cumNodes[i] / 1e6 + prio(i, false) * 0.1
          : prio(i, false) * factor * (improved ? 1.2 : 1) / (1 + cumNodes[i] / 12000000);
        next.push({ i, p });
      }
    }
    active = next.sort((a, b) => b.p - a.p || a.i - b.i).map((x) => x.i);
  }
  if (process.env.RUBIK_DEBUG) {
    console.error(JSON.stringify({ initMs, totalNodes: pool - remaining, p2nodes: wasm.p2NodesUsed(), lens: solutions.map((x) => x.length) }));
  }
  return solutions;
}

// Kit main -------------------------------------------------------------------

function extractFacelets(text: string): string[] {
  const direct = text.toUpperCase().match(/[URFDLB]{54}/g);
  if (direct && direct.length > 0) return direct;
  const stripped = text.toUpperCase().replace(/[^URFDLB]/g, "");
  const out: string[] = [];
  for (let i = 0; i + 54 <= stripped.length; i += 54) out.push(stripped.slice(i, i + 54));
  return out;
}

function solveFacelets(facelets: string[]): string[] {
  const cubies: (Cubie | null)[] = facelets.map((f) => {
    try { return faceletToCubie(f); } catch { return null; }
  });
  const valid = cubies.filter((c): c is Cubie => c !== null);
  const solutions = solveSet(valid);
  let k = 0;
  return cubies.map((c) => (c === null ? "" : solutions[k++].map(moveName).join(" ")));
}

function main(): void {
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? "/input";
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
  let ids: string[] = [];
  try {
    ids = readdirSync(inputDir).filter((id) => existsSync(join(inputDir, id, "cube.txt"))).sort();
  } catch { ids = []; }
  if (ids.length > 0) {
    const facelets = ids.map(
      (id) => extractFacelets(readFileSync(join(inputDir, id, "cube.txt"), "utf8"))[0] ?? "",
    );
    const solutions = solveFacelets(facelets);
    ids.forEach((id, i) => {
      mkdirSync(join(outputDir, id), { recursive: true });
      writeFileSync(join(outputDir, id, "solution.txt"), solutions[i] + "\n");
    });
    return;
  }
  const args = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  const inputs = args.flatMap((a) => extractFacelets(a));
  if (inputs.length === 0) {
    console.error("no cube instances found (argv or /input)");
    process.exit(1);
  }
  process.stdout.write(solveFacelets(inputs).join("\n") + "\n");
}

main();
