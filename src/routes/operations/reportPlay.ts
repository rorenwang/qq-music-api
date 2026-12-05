import { reportPlayResult } from '../../services/user/reportPlay';
import { unverifiedWrite } from './unverifiedWrite';

// POST /user/report-play：上报一首歌的真实播放时长，计入 QQ 听歌时长。真账号验证前走实验写入入口。
export const reportPlay = unverifiedWrite(reportPlayResult);
