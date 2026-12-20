"use strict";

// 검색을 main 밖에서 돌리는 워커(chat-search.js의 searchRooms가 띄운다).
const { parentPort, workerData } = require("node:worker_threads");
const { searchTranscripts } = require("./chat-search");

parentPort.postMessage(searchTranscripts(workerData));
