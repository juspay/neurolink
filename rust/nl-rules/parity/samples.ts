/**
 * Inputs for the pattern comparison: strings built from a JavaScript regular
 * expression's own source, then mutated. Seeded, so every run is the same.
 */

let seed = 0x2545f491;

/** A number in [0, limit). */
export function random(limit: number): number {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return (seed >>> 0) % limit;
}

/** Characters on which JavaScript and Rust regex rules differ by default. */
const ODD = [
  " ",
  "\t",
  "\n",
  "\r",
  "\u00a0",
  "\u0085",
  "\u2028",
  "\ufeff",
  "\u3000",
  "é",
  "É",
  "ß",
  "K",
  "\u212a",
  "ſ",
  "s",
  "S",
  "ı",
  "İ",
  "i",
  "I",
  "σ",
  "ς",
  "Σ",
  "٣",
  "３",
  "_",
  "-",
  ".",
  ":",
  "/",
  "0",
  "7",
  "a",
  "Z",
  "😀",
  "{",
  "}",
  "[",
  "]",
  "(",
  ")",
  "&",
  "~",
  "#",
];

const pickOdd = () => ODD[random(ODD.length)];

/** A string that is likely to match `source`. */
export function sample(source: string): string {
  let at = 0;

  const escaped = (): string => {
    const c = source[at++];
    if (c === "d") {
      return String(random(10));
    }
    if (c === "w") {
      return "a1_"[random(3)];
    }
    if (c === "s") {
      return " ";
    }
    if (c === "D" || c === "S" || c === "W") {
      return c === "W" ? "-" : "x";
    }
    if (c === "b" || c === "B") {
      return "";
    }
    return c === "n" ? "\n" : c;
  };

  const characterClass = (): string => {
    const negated = source[at] === "^";
    if (negated) {
      at++;
    }
    const members: string[] = [];
    while (at < source.length && source[at] !== "]") {
      if (source[at] === "\\") {
        at++;
        members.push(escaped());
        continue;
      }
      const low = source[at++];
      if (source[at] === "-" && source[at + 1] !== "]") {
        const high = source[at + 1];
        at += 2;
        members.push(
          String.fromCharCode(
            low.charCodeAt(0) +
              random(high.charCodeAt(0) - low.charCodeAt(0) + 1),
          ),
        );
      } else {
        members.push(low);
      }
    }
    at++;
    if (negated) {
      return ["x", "q", "5", " ", "é"].find((c) => !members.includes(c)) ?? "x";
    }
    return members.length ? members[random(members.length)] : "";
  };

  const sequence = (): string => {
    const branches = [""];
    while (at < source.length && source[at] !== ")") {
      const c = source[at++];
      if (c === "|") {
        branches.push("");
        continue;
      }
      let atom: () => string;
      const start = at - 1;
      if (c === "(") {
        const negative =
          source.startsWith("?!", at) || source.startsWith("?<!", at);
        const prefix = /^\?(?::|=|!|<=|<!|<\w+>)/.exec(source.slice(at));
        at += prefix?.[0].length ?? 0;
        const inner = sequence();
        at++;
        atom = () => (negative ? "" : inner);
      } else if (c === "[") {
        const value = characterClass();
        atom = () => value;
      } else if (c === "\\") {
        const value = escaped();
        atom = () => value;
      } else if (c === "^" || c === "$") {
        atom = () => "";
      } else if (c === ".") {
        atom = () => "x-5 "[random(4)];
      } else {
        atom = () => source[start];
      }
      let times = 1;
      const bounded = /^\{(\d+)(,(\d*))?\}/.exec(source.slice(at));
      if (bounded) {
        at += bounded[0].length;
        const low = Number(bounded[1]);
        const high = bounded[2] ? Number(bounded[3] || low + 3) : low;
        times = [low, high, low + random(high - low + 1)][random(3)];
      } else if (source[at] === "*" || source[at] === "+") {
        times = (source[at] === "+" ? 1 : 0) + random(3);
        at++;
      } else if (source[at] === "?") {
        times = random(2);
        at++;
      }
      if (source[at] === "?") {
        at++;
      }
      let text = "";
      for (let i = 0; i < times; i++) {
        text += atom();
      }
      branches[branches.length - 1] += text;
    }
    return branches[random(branches.length)];
  };

  return sequence();
}

/** Samples of `source`, and near misses of them. */
export function inputs(source: string, count: number): string[] {
  const out = new Set<string>(["", "x", " "]);
  for (let i = 0; i < count; i++) {
    const base = sample(source);
    const at = random(base.length + 1);
    const variants = [
      base,
      base.toUpperCase(),
      base.toLowerCase(),
      `${pickOdd()}${base}`,
      `${base}${pickOdd()}`,
      `prefix ${base} suffix`,
      `${base}\n`,
      base.slice(0, at) + pickOdd() + base.slice(at),
      base.slice(0, at) + pickOdd() + base.slice(at + 1),
      base.slice(0, at) + base.slice(at + 1),
      base.replace(/ /g, pickOdd()),
      base.replace(/s/i, "ſ"),
      base.replace(/k/i, "\u212a"),
      base.replace(/\d/, "３"),
    ];
    for (const variant of variants) {
      // A cut inside a surrogate pair is not text Rust can hold.
      out.add(variant.toWellFormed());
    }
  }
  return [...out];
}
