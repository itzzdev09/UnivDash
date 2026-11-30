"""Korean (2-set) letters back to the keys that typed them.

A password typed with the keyboard left in Korean mode arrives as Hangul ("ㅔㅁㄴㄴ재ㄱㅇ" for "password").
The pages already convert this in the browser (static/pw-keys.js); this is the same table for the server,
used as a second try at sign-in so an old cached page or a browser without scripts still gets in.
"""

_CHO = [
    "r",
    "R",
    "s",
    "e",
    "E",
    "f",
    "a",
    "q",
    "Q",
    "t",
    "T",
    "d",
    "w",
    "W",
    "c",
    "z",
    "x",
    "v",
    "g",
]
_JUNG = [
    "k",
    "o",
    "i",
    "O",
    "j",
    "p",
    "u",
    "P",
    "h",
    "hk",
    "ho",
    "hl",
    "y",
    "n",
    "nj",
    "np",
    "nl",
    "b",
    "m",
    "ml",
    "l",
]
_JONG = [
    "",
    *[
        "r",
        "R",
        "rt",
        "s",
        "sw",
        "sg",
        "e",
        "f",
        "fr",
        "fa",
        "fq",
        "ft",
        "fx",
        "fv",
        "fg",
        "a",
        "q",
        "qt",
        "t",
        "T",
        "d",
        "w",
        "c",
        "z",
        "x",
        "v",
        "g",
    ],
]
# compatibility jamo U+3131 (ㄱ) … U+3163 (ㅣ), in code order
_JAMO = [
    "r",
    "R",
    "rt",
    "s",
    "sw",
    "sg",
    "e",
    "E",
    "f",
    "fr",
    "fa",
    "fq",
    "ft",
    "fx",
    "fv",
    "fg",
    "a",
    "q",
    "Q",
    "qt",
    "t",
    "T",
    "d",
    "w",
    "W",
    "c",
    "z",
    "x",
    "v",
    "g",
    "k",
    "o",
    "i",
    "O",
    "j",
    "p",
    "u",
    "P",
    "h",
    "hk",
    "ho",
    "hl",
    "y",
    "n",
    "nj",
    "np",
    "nl",
    "b",
    "m",
    "ml",
    "l",
]


def to_keys(text: str) -> str:
    out = []
    for ch in text:
        code = ord(ch)
        if 0xAC00 <= code <= 0xD7A3:
            n = code - 0xAC00
            out.append(_CHO[n // 588] + _JUNG[n % 588 // 28] + _JONG[n % 28])
        elif 0x3131 <= code <= 0x3163:
            out.append(_JAMO[code - 0x3131])
        else:
            out.append(ch)
    return "".join(out)
