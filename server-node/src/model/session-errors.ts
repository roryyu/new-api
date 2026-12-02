export class UserSessionInactiveError extends Error {
  constructor() {
    super('user session is inactive');
    this.name = 'UserSessionInactiveError';
  }
}
