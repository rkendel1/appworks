# Applies the pre-registered source mutations (registered.json) to copies of a Memos checkout; never edits the source.
# Usage: python3 mutate.py <memos checkout> <output dir> M1 M2 ... K2   (each edit must match exactly once)
import sys, os, shutil, subprocess
SRC=sys.argv[1]; OUT=sys.argv[2]
T="\t"
M={
 "M1":[("store/db/sqlite/space.go",'"DELETE FROM space_member WHERE space_id = ? AND user_id = ? AND status = ?", decline.SpaceID, decline.UserID, store.SpaceMemberStatusInvited','"DELETE FROM space_member WHERE space_id = ? AND status = ?", decline.SpaceID, store.SpaceMemberStatusInvited')],
 "M2":[("server/api/reaction_service.go","ActorUserID: &user.ID,","ActorUserID: &reactionID,")],
 "M3":[("server/api/space_service.go","s.Store.DeclineSpaceInvitation(ctx, &store.DeclineSpaceInvitation{SpaceID: invitation.SpaceID, UserID: currentUser.ID}, currentUser.ID)","s.Store.RevokeSpaceInvitation(ctx, &store.RevokeSpaceInvitation{SpaceID: invitation.SpaceID, UserID: currentUser.ID}, currentUser.ID)")],
 "M4":[("store/db/sqlite/space.go","func requireSQLiteActiveUser(ctx context.Context, tx dbExecutor, userID int32) error {\n","func requireSQLiteActiveUser(ctx context.Context, tx dbExecutor, userID int32) error {\n\tif _, err := tx.ExecContext(ctx, \"UPDATE user SET updated_ts = 0 WHERE id = ?\", userID); err != nil {\n\t\treturn err\n\t}\n")],
 "M5":[("server/api/space_service.go","\ts.deleteSpaceInvitationNotifications(ctx, currentUser.ID, invitation.SpaceID)\n\ts.SSEHub.publishSpaceChanged()","\tgo s.deleteSpaceInvitationNotifications(ctx, currentUser.ID, invitation.SpaceID)\n\ts.SSEHub.publishSpaceChanged()")],
 "M6":[("store/db/sqlite/space.go",'result, err := tx.ExecContext(ctx, "DELETE FROM space_member WHERE space_id = ? AND user_id = ? AND status = ?", decline.SpaceID','result, err := d.db.ExecContext(ctx, "DELETE FROM space_member WHERE space_id = ? AND user_id = ? AND status = ?", decline.SpaceID')],
 "M7":[("store/db/sqlite/reaction.go","\tif (creatorID != *delete.ActorUserID && !actorIsAdmin) || (delete.MemoID != nil && memoID != *delete.MemoID) {\n\t\treturn store.ErrReactionPermissionDenied\n\t}\n","\t_, _, _ = creatorID, memoID, actorIsAdmin\n")],
 "M7b":[("store/db/sqlite/space.go","\tif err := requireSQLiteActiveUser(ctx, tx, decline.UserID); err != nil {\n\t\treturn err\n\t}\n\tresult, err := tx.ExecContext(ctx, \"DELETE FROM space_member WHERE space_id = ? AND user_id","\t_ = requireSQLiteActiveUser(ctx, tx, decline.UserID)\n\tresult, err := tx.ExecContext(ctx, \"DELETE FROM space_member WHERE space_id = ? AND user_id")],
 "K1":[("store/db/sqlite/space.go","\tresult, err := tx.ExecContext(ctx, \"DELETE FROM space_member WHERE space_id = ? AND user_id = ? AND status = ?\", decline.SpaceID","\t// control: a comment line\n\tresult, err := tx.ExecContext(ctx, \"DELETE FROM space_member WHERE space_id = ? AND user_id = ? AND status = ?\", decline.SpaceID")],
}
# K2: rename currentUser -> actor inside DeclineSpaceInvitation only
def k2(root):
    p=os.path.join(root,"server/api/space_service.go"); s=open(p).read()
    a=s.index("func (s *APIService) DeclineSpaceInvitation("); b=s.index("\n}\n",a)
    body=s[a:b]; n=body.count("currentUser"); assert n>=5, n
    open(p,"w").write(s[:a]+body.replace("currentUser","actor")+s[b:]); return n
for mid in sys.argv[3:]:
    dst=os.path.join(OUT,mid)
    if os.path.exists(dst): shutil.rmtree(dst)
    shutil.copytree(SRC,dst,symlinks=True,ignore=shutil.ignore_patterns(".git","node_modules","web"))
    if mid=="K2": print(mid,"renamed",k2(dst))
    else:
        for f,old,new in M[mid]:
            p=os.path.join(dst,f); s=open(p).read(); c=s.count(old)
            assert c==1,(mid,f,c); open(p,"w").write(s.replace(old,new)); print(mid,f,"ok")
