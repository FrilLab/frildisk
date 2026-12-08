export interface PageOpResult<T> {
  ok: boolean;
  data?: T;
  errorCode?: string;
  errorMessage?: string;
}
