# FateDB Technical Paper

Single-column LaTeX systems paper for FateDB (`paper/fatedb.tex` → `sites/fatedb.leostera.dev/public/paper.pdf`):

- **Title:** *FateDB: A Serverless Edge Graph Database with Mechanized Protocol and Algorithmic Verification*
- **Published PDF:** <https://fatedb.leostera.dev/paper.pdf>

## Build

```sh
brew install tectonic
tectonic -X compile paper/fatedb.tex
cp paper/fatedb.pdf sites/fatedb.leostera.dev/public/paper.pdf
```
