# THIRD_PARTY_NOTICES: isolated diagram experiments

- [Leafer UI](https://github.com/leaferjs/leafer-ui), npm leafer-ui 2.3.5, dist/web.module.min.js. MIT, Copyright (c) 2023-present, Chao (Leafer) Wan.
- [noddle draw](https://github.com/noddle-dev/noddle-draw/tree/d00da0b076bda8cbbac132da2a5cc7ddbf5c05e0/web), commit d00da0b076bda8cbbac132da2a5cc7ddbf5c05e0, web/src/features/diagram/DiagramLayer.tsx and web/src/state/diagramStore.ts with their upstream imports. MIT, Copyright (c) 2026 Khanh Ngo and noddle contributors.
- The isolated comparison uses noddle's own web/package-lock.json outside the Tasklog dependency tree. [React, ReactDOM 18.3.1 and scheduler 0.23.2](https://github.com/facebook/react): MIT, Copyright (c) Facebook, Inc. and its affiliates. [use-sync-external-store 1.6.0](https://github.com/facebook/react/tree/main/packages/use-sync-external-store): MIT, Copyright (c) Meta Platforms, Inc. and affiliates. [Zustand 4.5.7](https://github.com/pmndrs/zustand): MIT, Copyright (c) 2019 Paul Henschel.

No source changes to the dependencies. The benchmark builds local minified copies only. No upstream bundle, fonts or icons are distributed with this harness. Keep the original LICENSE files with any copies. No benchmark dependency is added to Tasklog's Bun lock.

## MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
