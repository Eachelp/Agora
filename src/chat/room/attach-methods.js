"use strict";

// ChatRoom(chat-room.js)의 메서드를 여러 파일에 나눠 두고 클래스에 붙이는 도우미.
// 메서드 묶음은 class 문법으로 쓰고, 그 prototype의 속성(메서드·접근자)을 설명자 그대로 옮긴다.
// 그래서 클래스 안에 직접 쓴 메서드와 같다: 열거되지 않고, strict 모드이며, this는 인스턴스다.
// 이미 있는 이름이면 던진다. 두 묶음이 같은 메서드를 정의해 하나가 조용히 덮이는 일을 막는다.
function attachMethods(target, source) {
  for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(source.prototype))) {
    if (name === "constructor") continue;
    if (Object.prototype.hasOwnProperty.call(target.prototype, name)) {
      throw new Error(`${target.name}.prototype.${name}가 이미 있습니다(${source.name}).`);
    }
    Object.defineProperty(target.prototype, name, descriptor);
  }
}

module.exports = { attachMethods };
