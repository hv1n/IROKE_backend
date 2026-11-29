// 브라우저 전처리 설정(embed.json) 식별자 = "<model.name>@v<version>+<파일 바이트 sha256 앞 8자리>".
// 브라우저(client/src/embed/config.ts)는 같은 파일로 같은 값을 계산해 보낸다. 서버는 이 값과 다르면 분류기를 쓰지 않는다.
// embed.json을 바꾸면 이 값도 바꾼다 (test/classifier.test.ts가 파일 해시와 같은지 확인).
export const EMBED_MODEL = 'dinov2-small@v2+0c40c404';
